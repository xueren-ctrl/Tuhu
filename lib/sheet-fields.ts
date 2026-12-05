/**
 * 各「表」的列定义 + 状态 → 表 的映射（纯常量，客户端可安全引用）
 *
 * 这是 Stage 9 的核心约定文件。两条规则：
 *
 * ① **状态决定这个人出现在哪些表**（STATUS_SHEETS）：
 *      候选中 → 哪都不出现；已面试 → 招聘面试登记表；
 *      已入职 → 在职 + 招聘面试登记表 + 薪资表； 离职 → 离职 + 招聘面试登记表 + 薪资表；
 *      南昌3店 / 运营部 / 运营部离职 → 各自的表 + 招聘面试登记表 + 薪资表；
 *      其他 → 只出现在「其他」表。
 *    「数据库」表不受状态限制，包含全部员工。
 *
 * ② **每张表按自己的列清单渲染**（SHEET_COLUMNS）：
 *    列名与顺序与 Excel 该 Sheet 一致；同一份数据在不同表里列名可能不同
 *    （如「工资卡的开户银行支行」/「开户行」都指向 bankBranch），
 *    所以这里用 source 把「列」映射到员工字段。
 *    以 `__` 包裹的是**计算列**（序号 / 在职年限 / 是否满7天 …），不落库、实时算。
 */

import type { SensitiveKind } from "./sheet-service";

/**
 * 字段 → 敏感类型（决定打码方式）
 * 与 listEmployees 的脱敏口径一致：身份证 / 银行卡 / 电话 / 地址 / 薪资。
 */
const SENSITIVE_KIND: Record<string, SensitiveKind> = {
  idCardNo: "idcard",
  phone: "phone",
  workPhone: "phone",
  emergencyPhone1: "phone",
  emergencyPhone2: "phone",
  bankAccountNo: "bankcard",
  currentAddress: "address",
  householdAddress: "address",
  salaryTerms: "money",
  __salaryNote__: "money", // 薪资说明（salaryTerms || remark），与 salaryTerms 同口径打码
  firstMonthGuarantee: "money",
  // 注意：socialInsurancePurchased（社保购买 / 是否买社保）是「是 / 否」字段，
  // 打码只会把它变成「··」看不出内容，不属于需要遮蔽的个人信息，故不打码。
};

/** 按来源字段自动补敏感标记 */
function col(label: string, source: string, excelColumn?: string): SheetColumnSpec {
  return { label, source, sensitive: SENSITIVE_KIND[source] ?? null, excelColumn };
}

/** 表名（与 Excel Sheet 一致，也是 /sheets/<key> 的路径） */
export const SHEET_KEYS = [
  "在职",
  "离职",
  "南昌3店",
  "运营部",
  "招聘面试登记表",
  "运营部离职",
  "薪资表",
  "数据库",
] as const;

export type SheetKey = (typeof SHEET_KEYS)[number];

/** 计算列标记 */
export const COMPUTED = {
  SEQ: "__seq__",
  STORE: "__storeName__",
  DEPARTMENT: "__departmentName__",
  POSITION: "__positionName__",
  AGE: "__age__",
  TENURE: "__tenure__", // 在职年限（离职算到离职日，未离职算到今天；2026-11-27 用户定）
  RESIGNED_TENURE: "__resignedTenure__", // 在职期限（离职时点）
  TENURE_ANY: "__tenureAny__", // 离职看离职时点，未离职看今天
  WORK_7DAYS: "__work7days__",
  WORK_2MONTHS: "__work2months__",
  STATUS: "__status__",
  // 2026-12-01（页面按人工表对齐 8.1-b/c/d）：与导出同一口径
  SALARY_NOTE: "__salaryNote__", // 薪资说明：salaryTerms || remark
  RESIGN_DATE_OR_RAW: "__resignDateOrRaw__", // 离职日期：解析出的日期，否则写原文
} as const;

export const COMPUTED_LABELS: Record<string, string> = {
  [COMPUTED.SEQ]: "序号",
  [COMPUTED.STORE]: "门店名称",
  [COMPUTED.DEPARTMENT]: "部门",
  [COMPUTED.POSITION]: "工种级别",
  [COMPUTED.AGE]: "年龄",
  [COMPUTED.TENURE]: "在职年限",
  [COMPUTED.RESIGNED_TENURE]: "在职期限",
  [COMPUTED.TENURE_ANY]: "在职年限",
  [COMPUTED.WORK_7DAYS]: "是否满7天",
  [COMPUTED.WORK_2MONTHS]: "是否入职满2个月",
  [COMPUTED.STATUS]: "状态",
  [COMPUTED.SALARY_NOTE]: "备注",
  [COMPUTED.RESIGN_DATE_OR_RAW]: "离职日期",
};

export interface SheetColumnSpec {
  /** 表头文字（与 Excel 该 Sheet 一致） */
  label: string;
  /** 取值来源：员工字段名，或 COMPUTED 里的计算列标记 */
  source: string;
  /** 敏感列类型（null = 不打码） */
  sensitive?: SensitiveKind | null;
  /** 该列在原 Excel 里的列位（用于详情页/表单提示） */
  excelColumn?: string;
}

// ------------------------------------------------------------
// 各表列定义（顺序 = Excel 列顺序）
// ------------------------------------------------------------

/** 在职 / 南昌3店 共用的门店人员列（两者列名与顺序一致） */
const STORE_STAFF_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("门店名称", COMPUTED.STORE),
  col("入职时间", "hireDate"),
  col("在职年限", COMPUTED.TENURE),
  col("姓名", "name"),
  col("身份证号", "idCardNo"),
  col("联系电话", "phone"),
  col("工种级别", COMPUTED.POSITION),
  col("职位备注", "positionNote"),
  col("是否住宿舍", "dormitory"),
  col("社保购买", "socialInsurancePurchased"),
  col("紧急联系人1", "emergencyContact1"),
  col("紧急联系人电话", "emergencyPhone1"),
  col("紧急联系人2", "emergencyContact2"),
  col("联系人电话", "emergencyPhone2"),
  col("劳动合同", "laborContract"),
  col("社保协议", "socialInsuranceAgreement"),
  col("消防承诺书", "fireSafetyCommitment"),
  col("宿舍免责协议", "dormitoryWaiver"),
  col("入职体检", "onboardingMedical"),
  col("工资卡的开户银行支行", "bankBranch"),
  col("银行卡账号", "bankAccountNo"),
  col("薪资待遇", "salaryTerms"),
  col("现居住地址", "currentAddress"),
  col("招聘人", "recruiterName"),
];

/**
 * 在职表列（24 列）：与南昌3店共用同一份底表，但人工「在职」表只有 24 列、
 * 没有「薪资待遇」列（导出侧 STAFF_COLUMNS.在职 同为 24 列，2026-11-24 已修）。
 * 南昌3店表确有「薪资待遇」列 W，保留 25 列。
 * 2026-12-01 按人工表对齐（8.1-e）：页面「在职」去掉薪资待遇列，南昌3店不动。
 */
const ACTIVE_STAFF_COLUMNS: SheetColumnSpec[] = STORE_STAFF_COLUMNS.filter(
  (c) => c.source !== "salaryTerms"
);

const RESIGNED_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("门店名称", COMPUTED.STORE),
  col("入职时间", "hireDate"),
  col("在职年限", COMPUTED.RESIGNED_TENURE),
  col("姓名", "name"),
  col("身份证号", "idCardNo"),
  col("联系电话", "phone"),
  col("工种级别", COMPUTED.POSITION),
  col("职位备注", "positionNote"),
  col("是否住宿舍", "dormitory"),
  col("社保购买", "socialInsurancePurchased"),
  col("紧急联系人1", "emergencyContact1"),
  col("联系人电话", "emergencyPhone1"),
  col("紧急联系人2", "emergencyContact2"),
  col("联系人电话", "emergencyPhone2"),
  col("劳动合同", "laborContract"),
  col("社保协议", "socialInsuranceAgreement"),
  col("消防承诺书", "fireSafetyCommitment"),
  col("宿舍免责协议", "dormitoryWaiver"),
  col("入职体检", "onboardingMedical"),
  col("开户行", "bankBranch"),
  col("银行卡账号", "bankAccountNo"),
  col("居住地址", "currentAddress"),
  col("离职原因", "resignReason"),
  // 2026-12-01 按人工表对齐（8.1-c）：只显示解析出的日期会丢「9/30已离职」这类原文，改与导出同口径
  col("备注（离职日期）", COMPUTED.RESIGN_DATE_OR_RAW),
  col("招聘人", "recruiterName"),
];

const RECRUIT_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("姓名", "name"),
  col("联系电话", "phone"),
  col("职位", COMPUTED.POSITION),
  col("年龄", COMPUTED.AGE),
  col("面试时间", "interviewDate"),
  col("面试地点", "interviewLocation"),
  col("面试结果", "interviewResult"),
  col("面试人", "interviewerName"),
  col("是否入职", "interviewHired"),
  col("入职日期", "hireDate"),
  // ⚠️ 模板只有 14 列：不要加 salaryTerms——第 12 列起会全部错位一位（2026-11-27 实测；导出侧已修，见 lib/excel-export-service.ts）
  col("简历表", "docResume"),
  col("面试评估表", "docInterviewEvaluation"),
  col("招聘人", "recruiterName"),
];

const OPS_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("门店名称", COMPUTED.STORE),
  col("入职时间", "hireDate"),
  col("在职年限", COMPUTED.TENURE),
  col("姓名", "name"),
  col("职位", COMPUTED.POSITION),
  col("是否住宿舍", "dormitory"),
  col("是否买社保", "socialInsurancePurchased"),
  // 原表这两列表头同名，实际一列是联系人、一列是电话，这里按实际含义命名
  col("紧急联系人", "emergencyContact1"),
  col("紧急联系人电话", "emergencyPhone1"),
  col("开户行", "bankBranch"),
  col("银行卡账号", "bankAccountNo"),
  col("身份证号", "idCardNo"),
  col("联系电话", "phone"),
  col("工作电话", "workPhone"),
  col("户籍地址", "householdAddress"),
];

const OPS_RESIGNED_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("门店名称", COMPUTED.STORE),
  col("入职时间", "hireDate"),
  // 2026-12-04 用户定（以人工表为准）：在职期限无离职日期时不再留空，
  // 改按在职年限算到今天（林炜哲：入职 2026-07-17 → 今天 = 0年4个月，与人工表一致）。
  // 本表无「首月保障」列，2026-11-24 离职表 C35/C36 错位问题不适用；离职表仍用 RESIGNED_TENURE。
  col("在职期限", COMPUTED.TENURE),
  col("姓名", "name"),
  col("职位", COMPUTED.POSITION),
  col("是否住宿舍", "dormitory"),
  col("是否买社保", "socialInsurancePurchased"),
  // 2026-12-01 按人工表对齐（8.1-a）：原表这两列表头虽是「劳动合同」「备注（薪资）」，
  // 实际填的是紧急联系人和电话；导出侧早已按实际含义取值，这里跟导出保持一致
  col("劳动合同", "emergencyContact1"),
  col("备注（薪资）", "emergencyPhone1"),
  col("开户行", "bankBranch"),
  col("银行卡账号", "bankAccountNo"),
  col("身份证号", "idCardNo"),
  col("联系电话", "phone"),
  col("工作电话", "workPhone"),
  col("户籍地址", "householdAddress"),
  // 2026-12-01 按人工表对齐（8.1-d）：与导出同口径，解析不出就写原文
  col("离职日期", COMPUTED.RESIGN_DATE_OR_RAW),
  col("离职原因", "resignReason"),
];

const SALARY_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("门店名称", COMPUTED.STORE),
  col("入职时间", "hireDate"),
  col("姓名", "name"),
  col("工种级别", COMPUTED.POSITION),
  col("首月保障", "firstMonthGuarantee"),
  /**
   * ⚠️ Stage 9.35 更正：这一列**必须保留**（用户 2026-09-28 明确纠正过）。
   * 薪资表里确实有**两列备注**，它们是：
   *   · 本列「备注」      = 薪资待遇（与在职表里的「薪资待遇」是**同一份数据**，
   *                        只是在薪资表里列名叫「备注」）
   *   · 「备注（重复列）」= 另一份人事记录（内容是「已劝退」「重新入职的」等）
   * 所以这里**列名保持 Excel 原样叫「备注」，数据源指向 `salaryTerms`**，
   * 同一份数据在「在职」表里显示为「薪资待遇」、在「薪资」表里显示为「备注」。
   * 编辑员工表单里只填**一个**「薪资待遇」框，不会重复。
   * 2026-12-01 按人工表对齐（8.1-b）：导出取 salaryTerms || remark，
   * 薪资说明记在 remark 里的人页面原来是空的，改与导出同口径。
   */
  col("备注", COMPUTED.SALARY_NOTE),
  col("招聘人", "recruiterName"),
  col("带教人", "mentorName"),
  col("入职表", "docOnboardingForm"),
  // ⚠️ 模板薪资表 15 列，第 11 列是「面试评估表」（2026-11-28 实测模板 K 列 265 个值；导出侧 SALARY_COLUMNS 第 11 列也是它，页面侧缺了会从第 11 列起整体错位）
  col("面试评估表", "docInterviewEvaluation"),
  col("证书级别", "certificateLevel"),
  col("备注（重复列）", "remark3"),
  col("是否满7天", COMPUTED.WORK_7DAYS),
  col("是否入职满2个月", COMPUTED.WORK_2MONTHS),
];

const DATABASE_COLUMNS: SheetColumnSpec[] = [
  col("序号", COMPUTED.SEQ),
  col("门店名称", COMPUTED.STORE),
  col("入职时间", "hireDate"),
  col("在职年限", COMPUTED.TENURE_ANY),
  col("姓名", "name"),
  col("身份证号", "idCardNo"),
  col("联系电话", "phone"),
  col("工种级别", COMPUTED.POSITION),
  col("职位备注", "positionNote"),
  col("是否住宿舍", "dormitory"),
  col("社保购买", "socialInsurancePurchased"),
  col("紧急联系人1", "emergencyContact1"),
  col("联系人电话", "emergencyPhone1"),
  col("紧急联系人2", "emergencyContact2"),
  col("联系人电话", "emergencyPhone2"),
  col("劳动合同", "laborContract"),
  col("社保协议", "socialInsuranceAgreement"),
  col("消防承诺书", "fireSafetyCommitment"),
  col("宿舍免责协议", "dormitoryWaiver"),
  col("入职体检", "onboardingMedical"),
  col("工资卡的开户银行支行", "bankBranch"),
  col("银行卡账号", "bankAccountNo"),
  // ⚠️ 模板数据库表 45 列，第 23 列是「现居住地址」——没有「薪资待遇」列（见 lib/excel-import/field-mapping.ts 2026-11-24 注）；不要在这里加 salaryTerms，否则 23 列起整体错位
  col("现居住地址", "currentAddress"),
  col("招聘人", "recruiterName"),
  col("离职原因", "resignReason"),
  // 2026-12-01 按人工表对齐（8.1-c）：与导出同口径，解析不出就写原文
  col("备注（离职日期）", COMPUTED.RESIGN_DATE_OR_RAW),
  col("年龄", COMPUTED.AGE),
  col("面试时间", "interviewDate"),
  col("面试地点", "interviewLocation"),
  col("面试结果", "interviewResult"),
  col("面试人", "interviewerName"),
  col("是否入职", "interviewHired"),
  col("简历表", "docResume"),
  col("面试评估表", "docInterviewEvaluation"),
  col("在职年限（离职）", COMPUTED.RESIGNED_TENURE),
  col("首月保障", "firstMonthGuarantee"),
  // 模板第 37 列「备注」(remark)：与薪资表里读 salaryTerms 的「备注」是两列不同的数据，不要混淆
  col("备注", "remark"),
  col("带教人", "mentorName"),
  col("入职表", "docOnboardingForm"),
  // 模板第 40 列「面试评估表」（重复列名，第二个面试评估表；字段 docInterviewEvaluation2）
  col("面试评估表（重复列）", "docInterviewEvaluation2"),
  col("证书级别", "certificateLevel"),
  col("备注（重复列）", "remark3"),
  col("是否满7天", COMPUTED.WORK_7DAYS),
  col("是否入职满2个月", COMPUTED.WORK_2MONTHS),
  col("未成年备注", "minorNote"),
];

/** 状态列：所有由员工数据生成的表都追加这一列（Excel 里没有，可用「列设置」隐藏） */
const STATUS_COLUMN: SheetColumnSpec = col("状态", COMPUTED.STATUS);

export const SHEET_COLUMNS: Record<SheetKey, SheetColumnSpec[]> = {
  在职: [...ACTIVE_STAFF_COLUMNS, STATUS_COLUMN],
  离职: [...RESIGNED_COLUMNS, STATUS_COLUMN],
  南昌3店: [...STORE_STAFF_COLUMNS, STATUS_COLUMN],
  运营部: [...OPS_COLUMNS, STATUS_COLUMN],
  招聘面试登记表: [...RECRUIT_COLUMNS, STATUS_COLUMN],
  运营部离职: [...OPS_RESIGNED_COLUMNS, STATUS_COLUMN],
  薪资表: [...SALARY_COLUMNS, STATUS_COLUMN],
  数据库: [...DATABASE_COLUMNS, STATUS_COLUMN],
};

// ------------------------------------------------------------
// 状态 → 表 映射（用户 2026-09-26 确认，不可自行改动）
// ------------------------------------------------------------

export const STATUS_SHEETS: Record<string, string[]> = {
  CANDIDATE: [],
  INTERVIEWED: ["招聘面试登记表"],
  ACTIVE: ["在职", "招聘面试登记表", "薪资表"],
  RESIGNED: ["离职", "招聘面试登记表", "薪资表"],
  NC3: ["南昌3店", "招聘面试登记表", "薪资表"],
  OPS: ["运营部", "招聘面试登记表", "薪资表"],
  OPS_RESIGNED: ["运营部离职", "招聘面试登记表", "薪资表"],
  OTHER: ["其他"],
};

/** 某张表应该包含哪些状态的人（「数据库」= 全部） */
export function statusesForSheet(sheet: string): string[] | null {
  if (sheet === "数据库") return null; // null = 不限状态
  // 2026-12-01 改：南昌3店/运营部/运营部离职三张表按门店筛人（见 storesForSheet），
  // 状态只区分在职/离职 —— NC3/OPS/OPS_RESIGNED 这三种状态数据库里从来没有，
  // 导入也不产生，按它们筛页面一直是空的（0 行）。
  if (sheet === "南昌3店" || sheet === "运营部") return ["ACTIVE"];
  if (sheet === "运营部离职") return ["RESIGNED"];
  return Object.entries(STATUS_SHEETS)
    .filter(([, sheets]) => sheets.includes(sheet))
    .map(([status]) => status);
}

/** 南昌3店的三家门店（唯一来源；员工「南昌3店」视图也用这份名单） */
export const NC3_STORES = ["南昌抚河中路店", "南昌崇仁人民大道店", "抚州乐安新二中店"];
/** 运营部店名 */
export const OPS_STORE = "运营部";

/**
 * 某张表应该包含哪些门店的人（2026-12-01 新增，用户定「按门店改」）。
 * 只有南昌3店/运营部/运营部离职三张表按门店筛，其余表不限门店。
 * 规则：南昌3店 = 三家店的在职人员；运营部 = 运营部店的在职人员；
 * 运营部离职 = 运营部店的已离职人员（离职的也同时在「离职」表）。
 */
export function storesForSheet(sheet: string): string[] | null {
  if (sheet === "南昌3店") return NC3_STORES;
  if (sheet === "运营部" || sheet === "运营部离职") return [OPS_STORE];
  return null;
}

/**
 * 某张表应该排除哪些门店的人（2026-12-05 新增，用户定）。
 * 「在职」是途虎门店的在职：运营部的人只在「运营部」，南昌3店的人只在「南昌3店」，
 * 所以在职表要排除运营部与南昌3店（否则在职会把 339 个在职全算进来，
 * 含运营部 8 人与南昌3店 15 人，与人工在职表 316 人对不上）。
 * 其余表不排除。
 */
export function storesExcludedForSheet(sheet: string): string[] | null {
  if (sheet === "在职") return [...NC3_STORES, OPS_STORE];
  return null;
}

/**
 * 表的数据底座（用户 2026-09-26 确认）：
 *   employee —— 完全由员工数据生成（新增/改状态会立刻反映）
 *   excel    —— **以导入时的 Excel 原始名单为准**（人数与原来完全一致），
 *               只把「在软件里新增的员工」按状态规则追加在后面。
 *
 * 「招聘面试登记表」与「薪资表」用 excel 底座：
 * 这两张表本来就是「2026 年的名单」，历史上有的人面试 / 薪资数据已经找不到了，
 * 用户明确要求「不补了」——所以名单不动，只让以后新增的人进来。
 */
export type SheetBase = "employee" | "excel";

export const SHEET_BASE: Record<string, SheetBase> = {
  在职: "employee",
  离职: "employee",
  南昌3店: "employee",
  运营部: "employee",
  运营部离职: "employee",
  招聘面试登记表: "excel",
  薪资表: "excel",
  数据库: "employee",
};

export function sheetBase(sheet: string): SheetBase {
  return SHEET_BASE[sheet] ?? "employee";
}

/** 该状态的人会出现在哪些表（给「改状态」页面做影响预览） */
export function sheetsForStatus(status: string): string[] {
  return STATUS_SHEETS[status] ?? [];
}

/** 表 → 中文说明（导航与标题共用） */
export const SHEET_LABEL: Record<string, string> = {
  在职: "在职",
  离职: "离职",
  南昌3店: "南昌3店",
  运营部: "运营部",
  招聘面试登记表: "招聘面试登记表",
  运营部离职: "运营部离职",
  薪资表: "薪资表",
  数据库: "数据库",
  其他: "其他",
};

// ------------------------------------------------------------
// 新增员工表单：两类字段（对应三张表的列名去重合并）
// ------------------------------------------------------------

export interface FormFieldSpec {
  /** 提交的字段名（Employee 字段，或 storeId / departmentId 这类外键） */
  key: string;
  label: string;
  section: string;
  /**
   * 表单控件类型
   * - text/textarea/date/number：普通输入
   * - select：用 `options` 里的固定选项渲染下拉
   * - storeSearch：门店搜索联想（候选=在职 36 + 南昌3店 3，见 store-scope-service）
   * - passfail：通过 / 不通过 / 留空（面试结果）
   * - tick：√ / 留空（材料类：简历表 / 面试评估表 / 入职表）
   */
  control: "text" | "textarea" | "date" | "number" | "select" | "storeSearch" | "passfail" | "tick";
  /** select 的固定选项；为空则用系统下拉（门店 / 职位） */
  options?: string[];
  sensitive?: boolean;
  hint?: string;
  required?: boolean;
  /** 该字段来自哪几张表（去重后合并的依据） */
  from: string[];
}

/** 计算列 → 可填写的表单字段（外键下拉） */
const COMPUTED_TO_FIELD: Record<string, { key: string; label: string; section: string }> = {
  [COMPUTED.STORE]: { key: "storeId", label: "门店名称", section: "① 基本信息" },
  [COMPUTED.POSITION]: { key: "positionId", label: "职位 / 工种级别", section: "③ 入职与岗位" },
  [COMPUTED.DEPARTMENT]: { key: "departmentId", label: "部门", section: "① 基本信息" },
  [COMPUTED.AGE]: { key: "age", label: "年龄", section: "① 基本信息" },
};

/** 合并「三张表的列」→ 表单字段（同一份数据只出现一次，列名取第一次出现的写法） */
function mergeColumns(sheets: SheetKey[], sectionOf: (source: string) => string): FormFieldSpec[] {
  const seen = new Map<string, FormFieldSpec>();
  for (const sheet of sheets) {
    for (const c of SHEET_COLUMNS[sheet]) {
      const src = c.source;
      if (src === "storeNameRaw") continue;
      const mapped = COMPUTED_TO_FIELD[src];
      // 其余计算列（序号 / 在职年限 / 状态 / 是否满7天 …）不进表单
      if (src.startsWith("__") && !mapped) continue;

      const key = mapped ? mapped.key : src;
      const label = mapped ? mapped.label : c.label;
      const section = mapped ? mapped.section : sectionOf(src);

      const exist = seen.get(key);
      if (exist) {
        if (!exist.from.includes(sheet)) exist.from.push(sheet);
        continue;
      }
      seen.set(key, {
        key,
        label,
        section,
        control: mapped ? "select" : controlOf(src),
        options: mapped ? undefined : optionsOf(src),
        sensitive: c.sensitive ? true : undefined,
        hint: c.excelColumn,
        from: [sheet],
      });
    }
  }
  return [...seen.values()];
}

function controlOf(source: string): FormFieldSpec["control"] {
  if (source === "hireDate" || source === "resignDate" || source === "interviewDate") return "date";
  if (source === "age") return "number";
  if (source === "salaryTerms" || source === "remark" || source === "remark3") return "textarea";
  // ⚠️ Stage 9.36（用户 2026-09-29 第三次强调）：**新增员工**表单里这三个也必须受控。
  //   之前只改了「编辑员工」表单，新增表单仍把它们当自由文本 → 用户填什么都进得去。
  //   面试地点 = 门店搜索下拉；面试结果 = 通过/不通过/空；材料三字段 = √/空。
  if (source === "interviewLocation") return "storeSearch";
  if (source === "interviewResult") return "passfail";
  if (
    source === "docResume" ||
    source === "docInterviewEvaluation" ||
    source === "docOnboardingForm"
  )
    return "tick";
  if (
    [
      "dormitory",
      "socialInsurancePurchased",
      "laborContract",
      "socialInsuranceAgreement",
      "fireSafetyCommitment",
      "dormitoryWaiver",
      "onboardingMedical",
      "interviewHired",
    ].includes(source)
  )
    return "select";
  return "text";
}

function optionsOf(source: string): string[] | undefined {
  if (
    [
      "dormitory",
      "socialInsurancePurchased",
      "laborContract",
      "socialInsuranceAgreement",
      "fireSafetyCommitment",
      "dormitoryWaiver",
      "onboardingMedical",
    ].includes(source)
  )
    return ["是", "否"];
  if (source === "interviewHired") return ["是", "否"];
  // ⚠️ 原为 ["通过","未通过","待定"] —— 用户 2026-09-29 明确口径是「通过 / 不通过 / 留空」，
  //   「未通过」用词不对、「待定」也不是用户要的（留空才是）。
  if (source === "interviewResult") return ["通过", "不通过"];
  return undefined;
}

/** 字段 → 分组标题 */
const SECTION_RULES: { test: (src: string) => boolean; section: string }[] = [
  { test: (s) => ["name", "idCardNo", "age", "phone", "workPhone"].includes(s), section: "① 基本信息" },
  { test: (s) => ["emergencyContact1", "emergencyPhone1", "emergencyContact2", "emergencyPhone2", "currentAddress", "householdAddress"].includes(s), section: "② 联系方式与紧急联系人" },
  { test: (s) => ["dormitory", "onboardingMedical", "mentorName", "certificateLevel", "positionNote", "hireDate"].includes(s), section: "③ 入职与岗位" },
  { test: (s) => ["socialInsurancePurchased", "laborContract", "socialInsuranceAgreement", "fireSafetyCommitment", "dormitoryWaiver"].includes(s), section: "④ 社保与合同证明" },
  { test: (s) => ["bankBranch", "bankAccountNo", "salaryTerms", "firstMonthGuarantee"].includes(s), section: "⑤ 银行卡与薪资" },
  { test: (s) => ["resignDate", "resignReason"].includes(s), section: "⑥ 离职信息" },
  { test: (s) => ["remark", "remark3", "minorNote"].includes(s), section: "⑦ 备注" },
  { test: (s) => true, section: "⑧ 招聘面试" },
];

const sectionOf = (src: string) => SECTION_RULES.find((r) => r.test(src))!.section;

/** 门店新员工：在职 ∪ 招聘面试登记表 ∪ 薪资表 */
export const STORE_NEW_FIELDS: FormFieldSpec[] = mergeColumns(
  ["在职", "招聘面试登记表", "薪资表"],
  sectionOf
);

/** 运营部新员工：运营部 ∪ 招聘面试登记表 ∪ 薪资表 */
export const OPS_NEW_FIELDS: FormFieldSpec[] = mergeColumns(
  ["运营部", "招聘面试登记表", "薪资表"],
  sectionOf
);

export type NewEmployeeKind = "STORE" | "OPS";

export const NEW_EMPLOYEE_KINDS: {
  kind: NewEmployeeKind;
  label: string;
  desc: string;
  fields: FormFieldSpec[];
  defaultStatus: string;
}[] = [
  {
    kind: "STORE",
    label: "门店员工",
    desc: "在职 / 南昌3店 / 离职 类人员（字段 = 在职 + 招聘面试登记表 + 薪资表 的列，合并去重）",
    fields: STORE_NEW_FIELDS,
    defaultStatus: "ACTIVE",
  },
  {
    kind: "OPS",
    label: "运营部员工",
    desc: "运营部 / 运营部离职 类人员（字段 = 运营部 + 招聘面试登记表 + 薪资表 的列，合并去重）",
    fields: OPS_NEW_FIELDS,
    defaultStatus: "OPS",
  },
];

export function formFieldsFor(kind: NewEmployeeKind): FormFieldSpec[] {
  return (NEW_EMPLOYEE_KINDS.find((k) => k.kind === kind) ?? NEW_EMPLOYEE_KINDS[0]).fields;
}
