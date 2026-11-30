import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { ApiService } from '../../core/services/api.service';
import { AuthService } from '../../core/services/auth.service';
import {
  REPORT_GROUPS,
  REPORT_GROUP_RESOLVERS,
  REPORT_ROW_FIELD,
  REPORT_TEMPLATES,
  ReportColumnDef,
  ReportFilterDef,
  ReportTemplateDef,
  labelize
} from './report-templates';
import { buildReportDocument, ReportDocumentModel } from './report-document';

interface FilterOption {
  value: string;
  label: string;
}

interface LocationChip {
  id: string;
  label: string;
}

interface SidebarItem {
  id: string;
  title: string;
  favorite: boolean;
}

interface SidebarSection {
  label: string;
  expanded: boolean;
  items: SidebarItem[];
}

const TERMINAL_STATUSES = ['culled', 'sold', 'archived', 'inactive', 'cancelled'];
const TEMPLATE_PRESETS = ['New Report', 'Weekly Summary', 'Monthly Summary', 'Board Pack', 'Field Handover'];

const FALLBACK_FILTER_VALUES: Partial<Record<string, string[]>> = {
  species: ['cattle', 'goat', 'sheep'],
  breed: ['Djallonke', 'Sanga', 'West African Dwarf'],
  sex: ['female', 'male'],
  status: ['active', 'alive', 'open', 'completed', 'pending'],
  severity: ['low', 'moderate', 'high', 'critical'],
  priority: ['normal', 'high', 'urgent']
};

@Component({
  selector: 'app-reports',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './reports.component.html',
  styleUrl: './reports.component.scss'
})
export class ReportsComponent implements OnInit, OnDestroy {
  readonly groups = REPORT_GROUPS;
  readonly presets = TEMPLATE_PRESETS;
  readonly copiesOptions = [1, 2, 3, 5];

  selectedId = 'livestock_summary';
  templateName = 'New Report';
  sidebarQuery = '';
  expanded: Record<string, boolean> = { 'Recommended Reports': true, 'Livestock Reports': true };

  dateFrom = this.isoDate(this.daysAgo(30));
  dateTo = this.isoDate(new Date());
  locationChips: LocationChip[] = [];
  locationQuery = '';
  locationPickerOpen = false;
  copies = 1;
  includeArchived = false;
  search = '';
  filterValues: Record<string, string> = {};

  // Dynamic Column Selector (Any 5)
  selectedColumnKeys: string[] = [];
  columnWarning = '';

  // Remarks / multi-select options
  availableRemarks = [
    'Check In',
    'Check Out',
    'Quarantine Review',
    'Veterinary Note',
    'Follow-up Needed',
    'Urgent Attention',
    'Internal Memo'
  ];
  selectedRemarks: string[] = ['Check In', 'Veterinary Note'];
  taxInclusive = true;
  showAmount = 'All';
  rateFrom: number | string | null = '';
  rateTo: number | string | null = '';

  favorites = new Set<string>();
  savedTemplates: Record<string, string[]> = {};

  rows: any[] = [];
  lookups: any = null;
  loading = false;
  generating = false;
  error = '';
  lastGenerated: Date | null = null;
  previewRows = 0;
  previewGroups = 0;
  previewModel: ReportDocumentModel | null = null;
  showDetailRows = true;
  businessName = 'Evolex Food Hub';

  private allLocations: { id: number; name: string; code?: string }[] = [];
  private querySub?: Subscription;
  private userSub?: Subscription;

  sidebarSections: SidebarSection[] = [];

  constructor(
    private readonly api: ApiService,
    public readonly auth: AuthService,
    private readonly route: ActivatedRoute,
    private readonly router: Router
  ) {}

  ngOnInit(): void {
    this.favorites = new Set<string>(this.readJson('reportFavorites', []));
    this.savedTemplates = this.readJson('reportTemplates', {});
    this.loadLookups();

    // Check query params for deep-linked report id
    const initialQueryId = this.route.snapshot.queryParamMap.get('id');
    const firstPermitted = this.allPermittedReportIds[0] || 'livestock_summary';

    let initialId = 'livestock_summary';
    if (initialQueryId && REPORT_TEMPLATES[initialQueryId] && this.isReportPermitted(initialQueryId)) {
      initialId = initialQueryId;
    } else {
      initialId = this.isReportPermitted(this.selectedId) ? this.selectedId : firstPermitted;
    }

    this.expandGroupContaining(initialId);
    this.selectReport(initialId, false);
    this.updateSidebarSections();

    this.userSub = this.auth.user$.subscribe(() => {
      this.updateSidebarSections();
    });

    // Watch query parameter changes (back/forward or external nav)
    this.querySub = this.route.queryParams.subscribe((params) => {
      const qId = params['id'];
      if (qId && REPORT_TEMPLATES[qId] && this.isReportPermitted(qId) && qId !== this.selectedId) {
        this.expandGroupContaining(qId);
        this.selectReport(qId, false);
        this.updateSidebarSections();
      }
    });
  }

  ngOnDestroy(): void {
    this.querySub?.unsubscribe();
    this.userSub?.unsubscribe();
  }

  /* ------------------------------------------------------------- permissions */

  isReportPermitted(id: string): boolean {
    const role = this.auth.user?.role?.toLowerCase();
    if (role === 'owner' || role === 'admin') return true;
    if (this.auth.hasPermission('*') || this.auth.hasPermission('all')) return true;
    return this.auth.hasPermission('reports.' + id) || this.auth.hasPermission('reports.view');
  }

  get canExport(): boolean {
    const role = this.auth.user?.role?.toLowerCase();
    if (role === 'owner' || role === 'admin') return true;
    if (this.auth.hasPermission('*') || this.auth.hasPermission('all')) return true;
    return this.auth.hasPermission('reports.export');
  }

  get allPermittedReportIds(): string[] {
    const ids: string[] = [];
    Object.keys(REPORT_TEMPLATES).forEach((id) => {
      if (this.isReportPermitted(id)) {
        ids.push(id);
      }
    });
    return ids;
  }

  /* ------------------------------------------------------------------ columns */

  get availableColumns(): ReportColumnDef[] {
    const role = this.auth.user?.role?.toLowerCase();
    return this.template.columns.filter((col) => {
      if (!col.permission) return true;
      if (role === 'owner' || role === 'admin') return true;
      if (this.auth.hasPermission('*') || this.auth.hasPermission('all')) return true;
      return this.auth.hasPermission(col.permission);
    });
  }

  get activeColumns(): ReportColumnDef[] {
    const available = this.availableColumns;
    return available.filter((c) => this.selectedColumnKeys.includes(c.key));
  }

  isColumnSelected(key: string): boolean {
    return this.selectedColumnKeys.includes(key);
  }

  toggleColumn(key: string): void {
    this.columnWarning = '';
    if (this.selectedColumnKeys.includes(key)) {
      if (this.selectedColumnKeys.length > 1) {
        this.selectedColumnKeys = this.selectedColumnKeys.filter((k) => k !== key);
      } else {
        this.columnWarning = 'At least 1 column must remain selected.';
        setTimeout(() => (this.columnWarning = ''), 3000);
      }
    } else {
      if (this.selectedColumnKeys.length < 5) {
        this.selectedColumnKeys = [...this.selectedColumnKeys, key];
      } else {
        this.columnWarning = 'You can select up to 5 columns.';
        setTimeout(() => (this.columnWarning = ''), 3000);
      }
    }
    this.refreshPreview();
  }

  /* ------------------------------------------------------------------ remarks */

  isRemarkSelected(rem: string): boolean {
    return this.selectedRemarks.includes(rem);
  }

  toggleRemark(rem: string): void {
    if (this.selectedRemarks.includes(rem)) {
      this.selectedRemarks = this.selectedRemarks.filter((r) => r !== rem);
    } else {
      this.selectedRemarks = [...this.selectedRemarks, rem];
    }
    this.refreshPreview();
  }

  get areAllRemarksSelected(): boolean {
    return this.availableRemarks.every((r) => this.selectedRemarks.includes(r));
  }

  toggleAllRemarks(): void {
    if (this.areAllRemarksSelected) {
      this.selectedRemarks = [];
    } else {
      this.selectedRemarks = [...this.availableRemarks];
    }
    this.refreshPreview();
  }

  /* ------------------------------------------------------------------ data */

  get template(): ReportTemplateDef {
    return REPORT_TEMPLATES[this.selectedId] || REPORT_TEMPLATES['livestock_summary'];
  }

  private ensureFilterDefaults(saved: Record<string, string> = {}): void {
    const next: Record<string, string> = {};
    for (const def of this.template.filters) {
      const val = saved[def.key];
      next[def.key] = val !== undefined && val !== null ? String(val) : '';
    }
    this.filterValues = next;
  }

  private loadLookups(): void {
    this.api.get<any>('/lookups').subscribe({
      next: (data) => {
        this.lookups = data ?? {};
        this.allLocations = (this.lookups.locations ?? []).map((loc: any) => ({
          id: loc.id,
          name: loc.name,
          code: loc.code
        }));
      },
      error: () => {
        this.lookups = {};
      }
    });
  }

  onReportClick(event: MouseEvent, id: string): void {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    this.selectReport(id, true);
  }

  selectReport(id: string, syncUrl = true): void {
    if (!REPORT_TEMPLATES[id]) {
      return;
    }
    if (!this.isReportPermitted(id)) {
      this.error = 'You do not have permission to view this report.';
      return;
    }
    this.selectedId = id;
    this.error = '';
    this.search = '';
    this.locationPickerOpen = false;
    this.columnWarning = '';

    if (syncUrl) {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { id },
        queryParamsHandling: 'merge',
        replaceUrl: true
      });
    }

    // Initialize default columns (up to 5)
    const avail = this.availableColumns;
    this.selectedColumnKeys = avail.slice(0, 5).map((c) => c.key);

    this.restoreState(id);
    this.ensureFilterDefaults(this.filterValues);
    this.loadRows();
  }

  loadRows(): void {
    this.loading = true;
    this.error = '';
    this.api.get<any>(this.template.endpoint).subscribe({
      next: (response) => {
        this.rows = Array.isArray(response) ? response : (response?.data ?? []);
        this.loading = false;
        // If a dated report has 0 matches because dateFrom === dateTo (single day), widen to 30 days so records are visible
        if (this.template.dateField && this.rows.length > 0 && this.dateFrom === this.dateTo) {
          const matchesToday = this.rows.some((r) => this.matchesFilters(r));
          if (!matchesToday) {
            this.dateFrom = this.isoDate(this.daysAgo(30));
          }
        }
        this.refreshPreview();
      },
      error: (err) => {
        this.rows = [];
        this.loading = false;
        this.error = err?.error?.message || 'Could not load data for this report. Please check your network and try again.';
        this.refreshPreview();
      }
    });
  }

  /* --------------------------------------------------------------- filters */

  optionsFor(def: ReportFilterDef): FilterOption[] {
    const source = def.source;
    if (source === 'location') {
      if (this.allLocations.length) {
        return this.allLocations.map((loc) => ({
          value: String(loc.id),
          label: `${loc.code ? loc.code + ' — ' : ''}${loc.name}`
        }));
      }
      const locMap = new Map<string, string>();
      this.rows.forEach((row) => {
        const loc = row.location;
        if (loc?.id && loc?.name) {
          locMap.set(String(loc.id), `${loc.code ? loc.code + ' — ' : ''}${loc.name}`);
        }
      });
      return [...locMap.entries()].map(([value, label]) => ({ value, label }));
    }
    if (source === 'supplier') {
      if (this.lookups?.suppliers?.length) {
        return this.lookups.suppliers.map((s: any) => ({ value: String(s.id), label: s.name }));
      }
      const supMap = new Map<string, string>();
      this.rows.forEach((row) => {
        const id = row.supplier_id ?? row.supplier?.id;
        const name = row.supplier?.name ?? row.supplier_name;
        if (name) {
          supMap.set(String(id ?? name), String(name));
        }
      });
      return [...supMap.entries()].map(([value, label]) => ({ value, label }));
    }
    if (source === 'user' && this.lookups?.users?.length) {
      return this.lookups.users.map((u: any) => ({ value: String(u.id), label: u.name }));
    }
    if (source === 'employee' && this.lookups?.employees?.length) {
      return this.lookups.employees.map((e: any) => ({ value: String(e.id), label: e.name }));
    }
    const field = REPORT_ROW_FIELD[source];
    if (!field) {
      return [];
    }
    const values = new Set<string>();
    this.rows.forEach((row) => {
      const raw = row[field] ?? (field === 'type' ? row.treatment_type : undefined);
      if (raw !== null && raw !== undefined && raw !== '') {
        values.add(String(raw));
      }
    });
    if (values.size === 0 && FALLBACK_FILTER_VALUES[source]) {
      FALLBACK_FILTER_VALUES[source]!.forEach((v) => values.add(v));
    }
    return [...values].sort().map((value) => ({ value, label: labelize(value) }));
  }

  toggleLocation(loc: { id: number; name: string; code?: string }): void {
    const id = String(loc.id);
    const existing = this.locationChips.find((chip) => chip.id === id);
    if (existing) {
      this.locationChips = this.locationChips.filter((chip) => chip.id !== id);
    } else {
      this.locationChips = [...this.locationChips, { id, label: `${loc.code ? loc.code + ' ' : ''}(${loc.name})` }];
    }
    this.locationQuery = '';
    this.refreshPreview();
  }

  removeLocation(id: string): void {
    this.locationChips = this.locationChips.filter((chip) => chip.id !== id);
    this.refreshPreview();
  }

  get filteredLocations(): { id: number; name: string; code?: string }[] {
    const query = this.locationQuery.trim().toLowerCase();
    if (!query) {
      return this.allLocations;
    }
    return this.allLocations.filter(
      (loc) => loc.name.toLowerCase().includes(query) || (loc.code ?? '').toLowerCase().includes(query)
    );
  }

  get locationLabel(): string {
    if (!this.locationChips.length) {
      return 'All Locations';
    }
    return this.locationChips.map((chip) => chip.label).join(', ');
  }

  isLocationSelected(loc: { id: number }): boolean {
    return this.locationChips.some((chip) => chip.id === String(loc.id));
  }

  private matchesFilters(row: any): boolean {
    const template = this.template;

    if (template.dateField) {
      const value =
        row[template.dateField] ??
        (template.dateField === 'requested_at' ? row.request_date : undefined);
      if (value) {
        const day = String(value).slice(0, 10);
        if (this.dateFrom && day < this.dateFrom) {
          return false;
        }
        if (this.dateTo && day > this.dateTo) {
          return false;
        }
      }
    }

    if (this.locationChips.length && (row.location_id || row.location?.id)) {
      const locId = String(row.location_id ?? row.location?.id);
      if (!this.locationChips.some((chip) => chip.id === locId)) {
        return false;
      }
    }

    for (const def of template.filters) {
      const selected = this.filterValues[def.key];
      if (!selected) {
        continue;
      }
      if (def.source === 'location') {
        const locId = String(row.location_id ?? row.location?.id ?? '');
        if (locId !== selected) {
          return false;
        }
        continue;
      }
      if (def.source === 'supplier') {
        const supplierId = String(row.supplier_id ?? row.supplier?.id ?? '');
        const supplierName = String(row.supplier?.name ?? row.supplier_name ?? '');
        if (supplierId !== selected && supplierName !== selected) {
          return false;
        }
        continue;
      }
      const field = REPORT_ROW_FIELD[def.source] ?? def.key;
      const rawVal = row[field] ?? (field === 'type' ? row.treatment_type : undefined);
      if (String(rawVal ?? '') !== selected) {
        return false;
      }
    }

    const minRate = this.rateFrom !== '' && this.rateFrom !== null ? Number(this.rateFrom) : null;
    const maxRate = this.rateTo !== '' && this.rateTo !== null ? Number(this.rateTo) : null;
    if ((minRate !== null && Number.isFinite(minRate)) || (maxRate !== null && Number.isFinite(maxRate))) {
      const rowAmount = Number(
        row.cost ?? row.amount ?? row.estimated_cost ?? row.average_cost ?? row.purchase_price ?? 0
      );
      if (minRate !== null && Number.isFinite(minRate) && rowAmount < minRate) {
        return false;
      }
      if (maxRate !== null && Number.isFinite(maxRate) && rowAmount > maxRate) {
        return false;
      }
    }

    if (!this.includeArchived && TERMINAL_STATUSES.includes(String(row.status ?? '').toLowerCase())) {
      return false;
    }

    if (this.search.trim()) {
      const haystack = JSON.stringify(row).toLowerCase();
      if (!haystack.includes(this.search.trim().toLowerCase())) {
        return false;
      }
    }

    return true;
  }

  get filterSummary(): string {
    const parts: string[] = [];
    this.template.filters.forEach((def) => {
      const value = this.filterValues[def.key];
      if (value) {
        parts.push(`${def.label}: ${labelize(value)}`);
      }
    });
    if (this.rateFrom !== '' && this.rateFrom !== null) {
      parts.push(`Min Valuation: ₵${this.rateFrom}`);
    }
    if (this.rateTo !== '' && this.rateTo !== null) {
      parts.push(`Max Valuation: ₵${this.rateTo}`);
    }
    if (this.includeArchived) {
      parts.push('Including archived records');
    }
    if (this.search.trim()) {
      parts.push(`Search: "${this.search.trim()}"`);
    }
    return parts.join(' · ');
  }

  /* ----------------------------------------------------------- aggregation */

  private refreshPreview(): void {
    const filtered = this.rows.filter((row) => this.matchesFilters(row));
    this.previewRows = filtered.length;
    this.previewGroups = new Set(filtered.map((row) => REPORT_GROUP_RESOLVERS[this.template.groupBy](row))).size;
    this.previewModel = this.buildModel(filtered);
    this.persistState();
  }

  onFilterChange(): void {
    this.refreshPreview();
  }

  private aggregate(
    column: { value?: (row: any) => number | string | null; aggregate?: string; kind: string },
    rows: any[]
  ): string {
    if (!column.value) {
      return formatNumber(rows.length, column.kind);
    }
    const values = rows.map((row) => column.value!(row));
    const numbers = values.filter((v): v is number => typeof v === 'number');

    switch (column.aggregate) {
      case 'count':
        return formatNumber(rows.length, column.kind);
      case 'count-distinct':
        return formatNumber(new Set(values.map((v) => String(v))).size, column.kind);
      case 'avg':
        return numbers.length
          ? formatNumber(numbers.reduce((acc, value) => acc + value, 0) / numbers.length, column.kind)
          : formatNumber(0, column.kind);
      default:
        return formatNumber(numbers.reduce((acc, value) => acc + value, 0), column.kind);
    }
  }

  private cellText(
    column: { value?: (row: any) => number | string | null; kind: string; unit?: string },
    row: any
  ): string {
    if (!column.value) {
      return '—';
    }
    const value = column.value(row);
    if (value === null || value === undefined || value === '') {
      return '—';
    }
    if (typeof value === 'number') {
      return formatNumber(value, column.kind, column.unit);
    }
    return String(value);
  }

  firstColumnLabel(): string {
    switch (this.template.groupBy) {
      case 'location':
        return 'Location';
      case 'department':
        return 'Department';
      case 'condition':
        return 'Condition';
      case 'medicine':
        return 'Medicine';
      case 'supplier':
        return 'Supplier';
      case 'category':
        return 'Category';
      case 'breed':
        return 'Breed';
      case 'module':
        return 'Module';
      case 'type':
        return 'Type';
      case 'status':
        return 'Status';
      default:
        return 'Species';
    }
  }

  private buildModel(preFiltered?: any[]): ReportDocumentModel {
    const template = this.template;
    const filtered = preFiltered ?? this.rows.filter((row) => this.matchesFilters(row));
    const buckets = new Map<string, any[]>();
    filtered.forEach((row) => {
      const label = REPORT_GROUP_RESOLVERS[template.groupBy](row);
      if (!buckets.has(label)) {
        buckets.set(label, []);
      }
      buckets.get(label)!.push(row);
    });

    const activeCols = this.activeColumns;

    const groups = [...buckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([label, rows]) => ({
        label,
        rows: rows.map((row) => ({
          cells: [
            row.animal_id ?? row.employee_code ?? row.item_id ?? row.ticket_number ?? row.request_number ?? row.title ?? row.description ?? label,
            ...activeCols.map((col) => this.cellText(col as any, row))
          ]
        })),
        subtotal: activeCols.map((col) => this.aggregate(col as any, rows))
      }));

    return {
      businessName: this.businessName,
      title: template.title,
      templateName: this.templateName,
      dateFrom: this.dateFrom,
      dateTo: this.dateTo,
      locationLabel: this.locationLabel,
      filterSummary: this.filterSummary,
      generatedAt: new Date().toLocaleString(),
      columns: [
        { label: this.firstColumnLabel(), align: 'left' },
        ...activeCols.map((col) => ({ label: col.label, align: col.align ?? 'right' }))
      ],
      groups,
      grandTotal: activeCols.map((col) => this.aggregate(col as any, filtered)),
      emptyHint: template.emptyHint,
      hasData: filtered.length > 0
    };
  }

  /* -------------------------------------------------------------- actions */

  runReport(): void {
    this.generating = true;
    this.error = '';
    const model = this.buildModel();
    this.previewModel = model;
    const doc = buildReportDocument(model);
    const tab = window.open('', '_blank');
    if (tab) {
      tab.document.open();
      tab.document.write(doc);
      tab.document.close();
    } else {
      const previewEl = document.getElementById('report-live-preview');
      previewEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    this.generating = false;
    this.lastGenerated = new Date();
  }

  printPreview(): void {
    window.print();
  }

  exportCsv(): void {
    if (!this.canExport) {
      this.error = 'Permission denied: reports.export permission is required to export data.';
      return;
    }

    const filtered = this.rows.filter((row) => this.matchesFilters(row));
    if (!filtered.length) {
      this.error = 'No data available to export for the selected filters.';
      return;
    }

    const activeCols = this.activeColumns;
    const headers = [this.firstColumnLabel(), ...activeCols.map((c) => c.label)];

    const csvRows: string[] = [headers.map((h) => `"${h.replace(/"/g, '""')}"`).join(',')];

    filtered.forEach((row) => {
      const firstVal = row.animal_id ?? row.employee_code ?? row.item_id ?? row.ticket_number ?? row.request_number ?? REPORT_GROUP_RESOLVERS[this.template.groupBy](row);
      const cells = [
        firstVal,
        ...activeCols.map((col) => {
          if (!col.value) return '';
          const val = col.value(row);
          return val !== null && val !== undefined ? String(val) : '';
        })
      ];
      csvRows.push(cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','));
    });

    const blob = new Blob([csvRows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `${this.template.id}_${this.isoDate(new Date())}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  reset(): void {
    this.ensureFilterDefaults({});
    this.search = '';
    this.locationChips = [];
    this.includeArchived = false;
    this.copies = 1;
    this.rateFrom = '';
    this.rateTo = '';
    this.showAmount = 'All';
    this.selectedRemarks = ['Check In', 'Veterinary Note'];
    this.dateFrom = this.isoDate(this.daysAgo(30));
    this.dateTo = this.isoDate(new Date());

    // Reset columns to defaults
    const avail = this.availableColumns;
    this.selectedColumnKeys = avail.slice(0, 5).map((c) => c.key);

    this.refreshPreview();
  }

  applyQuickRange(range: 'today' | 'week' | 'month' | 'last30'): void {
    const today = new Date();
    const from = new Date(today);
    if (range === 'week') {
      from.setDate(today.getDate() - 7);
    } else if (range === 'month') {
      from.setMonth(today.getMonth() - 1);
    } else if (range === 'last30') {
      from.setDate(today.getDate() - 30);
    }
    this.dateFrom = this.isoDate(from);
    this.dateTo = this.isoDate(today);
    this.refreshPreview();
  }

  saveTemplate(): void {
    const existing = this.savedTemplates[this.selectedId] ?? [];
    const name = `${this.template.title} ${existing.length + 1}`;
    this.savedTemplates = { ...this.savedTemplates, [this.selectedId]: [...existing, name] };
    localStorage.setItem('reportTemplates', JSON.stringify(this.savedTemplates));
    this.templateName = name;
    this.refreshPreview();
  }

  get templateOptions(): string[] {
    const saved = this.savedTemplates[this.selectedId] ?? [];
    return [...new Set([...TEMPLATE_PRESETS, ...saved])];
  }

  toggleFavorite(id: string): void {
    if (this.favorites.has(id)) {
      this.favorites.delete(id);
    } else {
      this.favorites.add(id);
    }
    localStorage.setItem('reportFavorites', JSON.stringify([...this.favorites]));
    this.updateSidebarSections();
  }

  isFavorite(id: string): boolean {
    return this.favorites.has(id);
  }

  /* -------------------------------------------------------------- sidebar */

  onSidebarQueryChange(): void {
    this.updateSidebarSections();
  }

  private expandGroupContaining(id: string): void {
    for (const group of this.groups) {
      if (group.reports.includes(id)) {
        this.expanded = { ...this.expanded, [group.label]: true };
      }
    }
  }

  isSectionOpen(label: string): boolean {
    if (this.sidebarQuery.trim()) {
      return true; // Auto-expand all matching sections during search
    }
    if (this.expanded[label] !== undefined) {
      return this.expanded[label];
    }
    return label === 'Recommended Reports' || label === 'Livestock Reports';
  }

  toggleSection(label: string): void {
    const nextState = !this.isSectionOpen(label);
    this.expanded = { ...this.expanded, [label]: nextState };
    this.updateSidebarSections();
  }

  trackByLabel(_index: number, section: SidebarSection): string {
    return section.label;
  }

  trackByItemId(_index: number, item: SidebarItem): string {
    return item.id;
  }

  private updateSidebarSections(): void {
    const query = this.sidebarQuery.trim().toLowerCase();
    const matchesQuery = (value: string) => !query || value.toLowerCase().includes(query);

    this.sidebarSections = this.groups
      .map((group) => {
        const matchingItems = group.reports
          .filter((id) => REPORT_TEMPLATES[id] && this.isReportPermitted(id))
          .map((id) => ({ id, title: REPORT_TEMPLATES[id].title, favorite: this.favorites.has(id) }))
          .filter((item) => matchesQuery(item.title) || matchesQuery(group.label));

        return {
          label: group.label,
          expanded: this.isSectionOpen(group.label),
          items: matchingItems
        };
      })
      .filter((section) => section.items.length > 0);
  }

  /* ------------------------------------------------------------- helpers */

  private readJson<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  }

  private persistState(): void {
    const all = this.readJson<Record<string, any>>('reportStates', {});
    all[this.selectedId] = {
      dateFrom: this.dateFrom,
      dateTo: this.dateTo,
      locationChips: this.locationChips,
      includeArchived: this.includeArchived,
      search: this.search,
      filterValues: this.filterValues,
      selectedColumnKeys: this.selectedColumnKeys
    };
    try {
      localStorage.setItem('reportStates', JSON.stringify(all));
    } catch {
      /* storage unavailable */
    }
  }

  private restoreState(id: string): void {
    const state = this.readJson<Record<string, any>>('reportStates', {})[id];
    const today = this.isoDate(new Date());
    const defaultFrom = REPORT_TEMPLATES[id]?.dateField ? this.isoDate(this.daysAgo(30)) : today;
    if (!state) {
      this.dateFrom = defaultFrom;
      this.dateTo = today;
      this.locationChips = [];
      this.includeArchived = false;
      this.search = '';
      this.ensureFilterDefaults({});
      return;
    }
    this.dateFrom = state.dateFrom ?? defaultFrom;
    this.dateTo = state.dateTo ?? today;
    this.locationChips = state.locationChips ?? [];
    this.includeArchived = !!state.includeArchived;
    this.search = state.search ?? '';
    this.ensureFilterDefaults(state.filterValues ?? {});
    if (state.selectedColumnKeys && Array.isArray(state.selectedColumnKeys) && state.selectedColumnKeys.length) {
      const availKeys = this.availableColumns.map((c) => c.key);
      const valid = state.selectedColumnKeys.filter((k: string) => availKeys.includes(k));
      if (valid.length) {
        this.selectedColumnKeys = valid.slice(0, 5);
      }
    }
  }

  private daysAgo(days: number): Date {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d;
  }

  private isoDate(date: Date): string {
    const copy = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return copy.toISOString().slice(0, 10);
  }
}

function formatNumber(value: number, kind: string, unit?: string): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (kind === 'money') {
    return `₵${safe.toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (kind === 'count') {
    return Math.round(safe).toLocaleString('en-GH');
  }
  const formatted = safe.toLocaleString('en-GH', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return unit ? `${formatted} ${unit}` : formatted;
}
