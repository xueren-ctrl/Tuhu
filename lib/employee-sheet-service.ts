/**
 * 员工驱动的「表」数据服务（Stage 9）
 *
 * 各表（在职 / 离职 / 南昌3店 / 运营部 / 招聘面试登记表 / 运营部离职 / 薪资表 / 数据库）
 * 一律由 Employee 表实时生成：
 *   ① 按状态筛选（`STATUS_SHEETS` —— 状态决定出现在哪些表；「数据库」= 全部），
 *      南昌3店/运营部/运营部离职三张表再按门店筛（`storesForSheet`，2026-12-01 改）；
 *   ② 按该表的列清单（`SHEET_COLUMNS`）逐格取值，计算列实时算、不落库；
 *   ③ 关键：列名可能因表而异（「工资卡的开户银行支行」/「开户行」都取 bankBranch），
 *      所以值是「按 source 字段」取的，不是按列名。
 *
 * 只读：不写任何数据。增删改一律走 employee-service。
 */
import { prisma } from "./prisma";
import { loadSheet } from "./sheet-service";
import { EMPLOYEE_STATUS_LABEL } from "./constants";
import { formatDate } from "./format";
import { hasCompletedTwoMonths, renderTenureCn } from "./tenure";
import type { SensitiveKind } from "./sheet-service";
import {
  COMPUTED,
  SHEET_COLUMNS,
  sheetBase,
  statusesForSheet,
  storesExcludedForSheet,
  storesForSheet,
  type SheetColumnSpec,
} from "./sheet-fields";

/**
 * 「Excel 原始名单」表里，软件新增员工的行号基准。
 * Excel 行号最大几千，Employee.id 当前一万多 —— 用一个高基数避开冲突，
 * 保证同一页里每行的 rowNo 唯一（抽屉的上/下一行、React key 都依赖它）。
 */
const NEW_ROW_BASE = 5_000_000;

export interface SheetColumn {
  index: number;
  label: string;
  /** 与 label 相同（保留字段以兼容 Sheet 数据表组件的列类型） */
  rawLabel: string;
  letter: string;
  source: string;
  sensitive: SensitiveKind | null;
  /** 计算列（不可直接编辑） */
  computed: boolean;
  filled: number;
  empty: boolean;
}

export interface SheetRowData {
  /** 行内唯一标识（Excel 底座的表：原始行用 Excel 行号，已建档的行用员工 id；员工底座：员工 id） */
  rowNo: number;
  /** 员工业务编号（THHR…），Excel 原始行未建档时为空 */
  employeeId: string;
  /**
   * 对应的员工档案 id —— 用来在行详情里跳转「打开员工档案」。
   * null = 这一行只是 Excel 原始名单，系统里没有对应档案（如只来面试没入职的人）。
   */
  employeeRef: number | null;
  cells: string[];
}

export interface LoadedEmployeeSheet {
  sheet: string;
  columns: SheetColumn[];
  rows: SheetRowData[];
  /** 行数来源拆分：Excel 原始名单 vs 在软件里新增的员工；linked = 原始行里已挂上员工档案的条数 */
  origin: { excel: number; employee: number; linked: number };
}

function excelLetter(n: number): string {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

type EmployeeLite = {
  id: number;
  employeeId: string;
  status: string;
  name: string;
  storeNameRaw: string | null;
  departmentNameRaw: string | null;
  jobGradeRaw: string | null;
  store: { name: string } | null;
  department: { name: string } | null;
  position: { name: string } | null;
} & Record<string, unknown>;

export const EMPLOYEE_SELECT = {
  id: true,
  employeeId: true,
  status: true,
  name: true,
  idCardNo: true,
  gender: true,
  age: true,
  ageRaw: true,
  minorNote: true,
  phone: true,
  workPhone: true,
  currentAddress: true,
  householdAddress: true,
  emergencyContact1: true,
  emergencyPhone1: true,
  emergencyContact2: true,
  emergencyPhone2: true,
  storeId: true,
  storeNameRaw: true,
  departmentId: true,
  departmentNameRaw: true,
  positionId: true,
  jobGradeRaw: true,
  positionNote: true,
  certificateLevel: true,
  hireDate: true,
  dormitory: true,
  mentorName: true,
  onboardingMedical: true,
  socialInsurancePurchased: true,
  salaryTerms: true,
  firstMonthGuarantee: true,
  bankBranch: true,
  bankAccountNo: true,
  laborContract: true,
  socialInsuranceAgreement: true,
  fireSafetyCommitment: true,
  dormitoryWaiver: true,
  docResume: true,
  docInterviewEvaluation: true,
  docOnboardingForm: true,
  docInterviewEvaluation2: true,
  resignDate: true,
  resignDateRaw: true,
  resignReason: true,
  recruiterName: true,
  interviewDate: true,
  interviewLocation: true,
  interviewResult: true,
  interviewerName: true,
  interviewHired: true,
  remark: true,
  remark3: true,
  computed7Days: true,
  computed2Months: true,
  tenureTextAtImport: true,
  resignedTenureText: true,
  store: { select: { name: true } },
  department: { select: { name: true } },
  position: { select: { name: true } },
} as const;

/** 单格取值：计算列实时算，普通列直取（日期统一 YYYY-MM-DD） */
function cellValue(emp: EmployeeLite, source: string, now: Date): string {
  const s = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

  switch (source) {
    case COMPUTED.STORE:
      return emp.store?.name ?? emp.department?.name ?? s(emp.storeNameRaw) ?? "";
    case COMPUTED.DEPARTMENT:
      return emp.department?.name ?? s(emp.departmentNameRaw) ?? "";
    case COMPUTED.POSITION:
      return s(emp.jobGradeRaw) || (emp.position?.name ?? "");
    case COMPUTED.AGE:
      return emp.age !== null && emp.age !== undefined ? String(emp.age) : s(emp.ageRaw);
    case COMPUTED.STATUS:
      return EMPLOYEE_STATUS_LABEL[emp.status] ?? emp.status;
    case COMPUTED.TENURE:
      // 2026-11-27 改（用户定）：离职算到离职日，在职算到今天（与导出 __tenure__ 同口径）。
      // 本列只用于在职/南昌3店/运营部表（均为在职员工），此次改动不改变现有显示；
      // 改这里是为统一“在职年限”字段的口径，避免以后混用。
      // 2026-12-03 B4：离职且无离职日期的显示 "—"（不继续涨）。
      return renderTenureCn(emp.hireDate as Date | null, emp.resignDate as Date | null, now, emp.status);
    case COMPUTED.RESIGNED_TENURE:
    case COMPUTED.TENURE_ANY:
      return renderTenureCn(emp.hireDate as Date | null, emp.resignDate as Date | null, now, emp.status);
    case COMPUTED.WORK_7DAYS: {
      if (!emp.hireDate) return "";
      const ref = (emp.resignDate as Date | null) ?? now;
      const days = Math.floor((ref.getTime() - (emp.hireDate as Date).getTime()) / 86_400_000);
      return days >= 7 ? "入职满7天" : "未达7天";
    }
    case COMPUTED.WORK_2MONTHS: {
      if (!emp.hireDate) return "";
      // 与 lib/tenure.ts 同口径：自然月加法；离职的以离职日为参考日
      const ref = (emp.resignDate as Date | null) ?? now;
      const done = hasCompletedTwoMonths(emp.hireDate as Date, ref);
      if (done === null) return "";
      return done ? "入职满2个月" : "未达2个月";
    }
    // 2026-12-01（页面按人工表对齐 8.1-b/c/d）：与导出同一口径
    case COMPUTED.SALARY_NOTE:
      // 薪资表第 7 列「备注」：薪资说明可能记在 salaryTerms，也可能记在 remark
      return s(emp.salaryTerms) || s(emp.remark);
    case COMPUTED.RESIGN_DATE_OR_RAW:
      // 离职日期（带原文回退）：「9/30已离职」这类文本只写解析日期会丢
      return formatDate(emp.resignDate as Date | null) || s(emp.resignDateRaw);
    case COMPUTED.SEQ:
      return "";
    default:
      break;
  }

  const raw = emp[source];
  if (raw === null || raw === undefined) return "";
  if (source === "hireDate" || source === "resignDate" || source === "interviewDate") {
    return formatDate(raw as Date);
  }
  return s(raw);
}

/**
 * 读取一张表（全部行，未分页）。返回 null 表示不认识的表名。
 * @param includeDeleted 是否把已停用（软删除）的档案也算进来 —— 默认只看在职档案
 */
export async function loadEmployeeSheet(
  sheet: string,
  opts?: { includeDeleted?: boolean }
): Promise<LoadedEmployeeSheet | null> {
  const specs: SheetColumnSpec[] | undefined = SHEET_COLUMNS[sheet as keyof typeof SHEET_COLUMNS];
  if (!specs) return null;

  const statuses = statusesForSheet(sheet);
  const stores = storesForSheet(sheet);
  const now = new Date();
  const base = sheetBase(sheet);
  const deletedFilter = opts?.includeDeleted ? {} : { deletedAt: null };

  // 员工驱动：按状态取人，逐格取值
  const loadEmployees = (where: Record<string, unknown>) =>
    prisma.employee.findMany({
      where: { ...deletedFilter, ...where } as never,
      select: EMPLOYEE_SELECT,
      orderBy: { employeeId: "asc" },
    }) as Promise<unknown[]>;

  const cellRow = (e: unknown): SheetRowData => {
    const emp = e as EmployeeLite;
    return {
      rowNo: emp.id,
      employeeId: emp.employeeId,
      employeeRef: emp.id,
      cells: specs.map((c) => cellValue(emp, c.source, now)),
    };
  };

  let rows: SheetRowData[];
  const origin = { excel: 0, employee: 0, linked: 0 };

  if (base === "excel") {
    // 以导入时的 Excel 原始名单为准（人数与原来完全一致），再追加软件新增的人
    const mirror = await loadSheet(sheet);
    const dataCols = specs.length - 1; // 最后一列是系统加的「状态」，原始行没有
    const statusIndex = specs.findIndex((c) => c.source === COMPUTED.STATUS);

    // 原始行 → 员工档案 的关联（唯一命中才建，见 scripts/link-sheet-rows.mjs）
    const links = await prisma.sheetRowEmployeeLink.findMany({
      where: { sheet },
      select: { rowNo: true, employeeId: true, employee: { select: { employeeId: true, status: true } } },
    });
    const linkBy = new Map(links.map((l) => [l.rowNo, l]));

    const mirrorRows: SheetRowData[] = (mirror?.rows ?? []).map((r) => {
      const link = linkBy.get(r.rowNo);
      const status = link
        ? (EMPLOYEE_STATUS_LABEL[link.employee.status] ?? link.employee.status)
        : "未建档";
      const cells = [
        ...r.cells.slice(0, dataCols),
        ...new Array(Math.max(0, dataCols - r.cells.length)).fill(""),
      ];
      if (statusIndex >= 0) cells[statusIndex] = status;
      if (link) origin.linked++;
      return {
        rowNo: link ? link.employeeId : r.rowNo, // 已建档的行用员工 id 当行标识，便于跳转档案
        employeeId: link ? link.employee.employeeId : "",
        employeeRef: link ? link.employeeId : null,
        cells,
      };
    });

    // 只追加「在软件里新建的员工」：状态符合规则才进表，历史数据不补
    const added = await loadEmployees({
      sourceSheet: null,
      ...(statuses ? { status: { in: statuses } } : {}),
    });
    rows = [...mirrorRows, ...added.map((e) => ({ ...cellRow(e), rowNo: NEW_ROW_BASE + (e as EmployeeLite).id }))];
    origin.excel = mirrorRows.length;
    origin.employee = added.length;
  } else {
    // 员工驱动：按状态 + 门店取人，逐格取值
    // （2026-12-01：南昌3店/运营部/运营部离职按门店筛，见 storesForSheet）
    // （2026-12-05：在职表排除运营部与南昌3店，见 storesExcludedForSheet ——
    //   在职是途虎门店的在职，运营部的人只在运营部，南昌3店的人只在南昌3店）
    const excluded = storesExcludedForSheet(sheet);
    const employees = await loadEmployees({
      ...(statuses ? { status: { in: statuses } } : {}),
      ...(stores ? { store: { name: { in: stores } } } : {}),
      ...(excluded ? { store: { name: { notIn: excluded } } } : {}),
    });
    rows = employees.map(cellRow);
    origin.employee = rows.length;
  }

  const columns: SheetColumn[] = specs.map((c, i) => {
    let filled = 0;
    for (const r of rows) if ((r.cells[i] ?? "").trim() !== "") filled++;
    return {
      index: i,
      label: c.label,
      rawLabel: c.label,
      letter: excelLetter(i + 1),
      source: c.source,
      sensitive: c.sensitive ?? null,
      computed: c.source.startsWith("__"),
      filled,
      empty: filled === 0,
    };
  });

  return { sheet, columns, rows, origin };
}

