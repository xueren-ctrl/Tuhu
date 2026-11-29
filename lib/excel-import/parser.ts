/**
 * Excel「数据库」Sheet 解析器（第五阶段 · 共享底座）
 *
 * 【这是全项目唯一的 Excel 解析实现】
 *   正式导入：parseFile()  → EmployeeRecord[] → Prisma
 *   导入预览：parseBuffer() → EmployeeRecord[] → Diff
 *
 * 两边共用同一份列映射、同一套归一化、同一个状态判定，
 * 因此不存在「预览看到的」与「实际写入的」不一致的可能。
 *
 * 解析阶段**不做脱敏**：脱敏只属于展示层。
 * 一旦在这里脱敏，写入数据库的就是脱敏后的残缺值（这是第五阶段要修的头号缺陷）。
 */
import ExcelJS from "exceljs";
import type { EmployeeRecord, ParseResult } from "./types";
import {
  EXPECTED_HEADER,
  SEQ_COL,
  SPEC_BY_FIELD,
  STORED_SPECS,
} from "./field-mapping";
import {
  RE_ID18,
  cellSafe,
  dateFromIso,
  digitsOnly,
  genderFromIdCard,
  isValidIdChecksum,
  isSlaveMergedCell,
  looksBankCard,
  looksBankName,
  looksIdCard,
  looksMobile,
  normalizeIdCard,
  normalizePhoneKeepRaw,
  parseDateIso,
  readCellValue,
} from "./normalization";
import { deriveStatus } from "./status";
import { IssueCollector, safeRawValue } from "./issue";
import { maskPhone } from "../mask";

export const DB_SHEET = "数据库";
export const HEADER_ROW = 2; // 第 1 行是上一版残留，第 2 行才是表头
export const FIRST_DATA_ROW = 3;
export const ROSTER_ACTIVE_SHEET = "在职";
export const ROSTER_RESIGNED_SHEET = "离职";

/**
 * 2026-11-29 S1/m4：坏行提示统一格式（五要素：行号、姓名、字段、错值、原因）。
 * CLI 阻断提示、放行汇总、预览共用同一份格式，不得各写一套。
 */
export function formatDomainViolationReport(
  dvs: { row: number; name: string; problems: string[] }[]
): string[] {
  return dvs.map((v) => `第 ${v.row} 行「${v.name}」：${v.problems.join("；")}`);
}

function emptyResult(error?: string): ParseResult {
  return {
    ok: false,
    error,
    sheetName: DB_SHEET,
    totalRows: 0,
    validRows: 0,
    skippedRows: 0,
    domainSkipped: 0,
    rows: [],
    issues: [],
    skipped: [],
    rosterActive: new Set(),
    rosterResigned: new Set(),
    headerMap: new Map(),
    domainViolations: [],
  };
}

/**
 * 2026-11-29 M-3：字段值域校验（防列错位回退）。
 * 南昌3店修复（32 条记录第 10–20 列左移）只改了 Employee，源文件与 SheetRow
 * 镜像里第 10 列仍是“在职”。任何人再跑一次导入，修复会被原样覆盖回去。
 * 这里在解析期拦截错位行：命中即记 ERROR 并阻断整次导入，输出行号。
 * 合法域（OpenCode M-3 建议）：
 *   dormitory 不得为“在职/中工/师傅/学徒”（状态或工种值串进了宿舍列）；
 *   laborContract / socialInsuranceAgreement / fireSafetyCommitment / dormitoryWaiver
 *     不得为 11 位手机号，也不得为“在职”；
 *   emergencyContact1 / emergencyContact2 不得为 11 位手机号（应为姓名）；
 *   emergencyPhone1 / emergencyPhone2 不得为“家人/父亲/母亲”等关系词（应为电话）。
 * 返回违规描述列表（空 = 通过）。
 */
const RELATION_WORDS = new Set([
  "家人", "父亲", "母亲", "爸爸", "妈妈", "爸", "妈", "丈夫", "妻子", "老公", "老婆",
  "儿子", "女儿", "哥哥", "姐姐", "弟弟", "妹妹", "亲属", "家属", "本人",
]);
const SHIFTED_DORMITORY = new Set(["在职", "中工", "师傅", "学徒", "离职"]);
function checkFieldDomain(
  values: Record<string, string | number | null>
): string[] {
  const problems: string[] = [];
  const s = (v: string | number | null): string =>
    v === null || v === undefined ? "" : String(v).trim();
  /** 2026-11-29 S1/M2：问题描述里不得出现手机号明文，一律脱敏（138****8888） */
  const shown = (v: string): string => (looksMobile(v) ? maskPhone(v) : v);
  const dormitory = s(values.dormitory);
  if (SHIFTED_DORMITORY.has(dormitory)) {
    problems.push(`是否住宿舍(dormitory)="${dormitory}"（状态/工种值串位）`);
  }
  for (const f of ["laborContract", "socialInsuranceAgreement", "fireSafetyCommitment", "dormitoryWaiver"] as const) {
    const v = s(values[f]);
    if (!v) continue;
    if (looksMobile(v)) {
      problems.push(`${f}="${shown(v)}"（手机号串进了是否题列）`);
    } else if (v === "在职" || v === "离职") {
      problems.push(`${f}="${v}"（状态值串进了是否题列）`);
    }
  }
  for (const f of ["emergencyContact1", "emergencyContact2"] as const) {
    const v = s(values[f]);
    if (v && looksMobile(v)) {
      problems.push(`${f}="${shown(v)}"（手机号串进了联系人姓名列）`);
    }
  }
  for (const f of ["emergencyPhone1", "emergencyPhone2"] as const) {
    const v = s(values[f]);
    if (v && RELATION_WORDS.has(v)) {
      problems.push(`${f}="${v}"（关系词串进了联系人电话列）`);
    }
  }
  return problems;
}

/** 按列读取名册（「在职」/「离职」Sheet）里的「姓名|入职日期」 */
function loadRosterKeys(ws: ExcelJS.Worksheet | undefined): Set<string> {
  const set = new Set<string>();
  if (!ws) return set;
  for (let r = FIRST_DATA_ROW; r <= ws.rowCount; r++) {
    const nameV = cellSafe(ws, r, 5);
    const name = typeof nameV === "string" ? nameV.trim() : nameV ? String(nameV) : null;
    if (!name || name.startsWith("=")) continue;
    const hd = parseDateIso(readCellValue(cellSafe(ws, r, 3)));
    set.add(`${name}|${hd ?? ""}`);
  }
  return set;
}

/** 解析已加载的工作簿 */
export function parseWorkbook(
  wb: ExcelJS.Workbook,
  opts?: {
    /** 2026-11-29 S1 人工放行：为 true 时值域违规行被跳过（不进 rows）但解析
     *  仍返回 ok:true，调用方须向用户明示被跳过的行。默认 false：命中即阻断。 */
    allowMisaligned?: boolean;
  }
): ParseResult {
  const ws = wb.getWorksheet(DB_SHEET);
  if (!ws) {
    return emptyResult(
      `未找到「${DB_SHEET}」Sheet。现有：${wb.worksheets.map((w) => w.name).join("、")}`
    );
  }

  const collector = new IssueCollector();
  const skipped: { row: number; reason: string }[] = [];

  // ---- 1. 表头校验（列错位会导致身份证写进银行卡列，必须先拦） ----
  const headerMap = new Map<number, string>();
  for (let c = 1; c <= ws.columnCount; c++) {
    const t = readCellValue(ws.getCell(HEADER_ROW, c).value);
    if (t) headerMap.set(c, t);
  }
  for (const [c, label] of EXPECTED_HEADER) {
    const actual = headerMap.get(c);
    if (actual !== label) {
      return {
        ...emptyResult(
          `表头校验失败：第 ${c} 列应为「${label}」，实际为「${actual ?? "空"}」。Excel 列顺序可能被改动，为避免错位迁移已终止。`
        ),
        headerMap,
      };
    }
  }

  // ---- 2. 名册（仅用于辅助判定状态，数据仍以「数据库」Sheet 为准） ----
  const rosterActive = loadRosterKeys(wb.getWorksheet(ROSTER_ACTIVE_SHEET));
  const rosterResigned = loadRosterKeys(wb.getWorksheet(ROSTER_RESIGNED_SHEET));

  // ---- 3. 逐行解析 ----
  const rows: EmployeeRecord[] = [];
  /** 2026-11-29 M-3：值域违规的行（命中即阻断整次导入） */
  const domainViolations: { row: number; name: string; problems: string[] }[] = [];
  const lastRow = ws.rowCount;

  for (let r = FIRST_DATA_ROW; r <= lastRow; r++) {
    /** 读取某列（合并单元格从属格视为空） */
    const read = (col: number): string | null => {
      const cell = ws.getCell(r, col);
      if (isSlaveMergedCell(cell)) return null;
      return readCellValue(cell.value, typeof cell.text === "string" ? cell.text : undefined, (raw, val) => {
        // 2026-11-29 S1f/M4：数值本身可能就是 16–19 位卡号或 18 位身份证，不得 rawValueIsSafe
        // 绕过脱敏；message 里也不得拼完整数值。行号 + 列号已能定位单元格。
        collector.add({
          row: r,
          field: `col${col}`,
          rawValue: raw,
          type: "PRECISION_RISK",
          message: `数值超出 JS 安全整数范围（${safeRawValue(null, String(val)) ?? ""}），可能已丢失精度，已按显示文本读取`,
        });
      });
    };

    const name = read(5);
    const seqRaw = read(SEQ_COL);

    // 整行判空
    if (!name && !read(2) && !read(3) && !read(6)) {
      skipped.push({ row: r, reason: "整行为空" });
      continue;
    }
    // 有数据但没姓名 → 计入异常，不静默丢弃
    if (!name) {
      skipped.push({ row: r, reason: "姓名为空" });
      collector.add({
        row: r,
        field: "name",
        type: "EMPTY_NAME",
        message: `第 ${r} 行有数据但「姓名」为空，已跳过（原始行仍保留在 Excel 中）`,
      });
      continue;
    }

    // ---------- 3.1 长数字字段：内容识别 + 列错位归位 ----------
    // ⚠️ 2026-11-26 修：电话列用 normalizeIdCard 而不是 digitsOnly 取值。
    //    digitsOnly 会把身份证末尾的 x 也去掉（"…01x" → 17 位数字），
    //    looksIdCard 认不出，导致「身份证在电话列、手机号在身份证列」的
    //    互换行（郭驰行 191 等 8 行）没被归位，身份证被当成电话存、电话被
    //    当成身份证存。normalizeIdCard 保留末位 X，电话仍是纯数字，两者一致。
    const cIdCard = normalizeIdCard(read(6));
    const phoneRaw = read(7);
    const cPhone = normalizeIdCard(phoneRaw);
    let cBank = digitsOnly(read(22));
    let cBankBranch = read(21);
    const bankColRaw = read(22);

    let idCard: string | null = null;
    let phone: string | null = null;
    /** 3.1 是否已决定 phone 的最终值。未决定时沿用 3.5 循环的 keep-raw 值
     *  （电话列无任何数字时，如「无法适应 已离职」，3.1 的 phone 是 null，
     *   不能用它覆盖掉循环里已保留的原文 —— 罗龙平行 198 实测）。 */
    let phoneDecided = false;
    const flags: string[] = [];

    // 场景 A：身份证列填的不是身份证，而电话列里才是
    if (!looksIdCard(cIdCard) && looksIdCard(cPhone)) {
      idCard = cPhone;
      flags.push("身份证号填写在「联系电话」列，已按内容归位到身份证号字段");
      // 电话列里是身份证号，不是电话 → phone 定为 null 或归位来的手机号，
      // 绝不能沿用循环里对该列的 keep-raw 值（那会把身份证号写进电话字段）。
      phoneDecided = true;
      collector.add({
        row: r,
        name,
        field: "phone",
        rawValue: cPhone,
        type: "FIELD_MISPLACED",
        message: "「联系电话」列内为 18 位身份证号，已归位到身份证号字段",
      });
      if (looksMobile(cIdCard)) {
        // ★ 2026-11-24 修：身份证/电话互换的另一半 —— 身份证列里是 11 位手机号，
        //    必须归位到联系电话字段。旧逻辑只纠了身份证、把手机号丢了，
        //    实测 37 人的电话因此丢失（罗建柔、陈俊杰、唐跃彬等）。
        phone = cIdCard;
        phoneDecided = true;
        flags.push("手机号填写在「身份证号」列，已按内容归位到联系电话字段");
        collector.add({
          row: r,
          name,
          field: "idCardNo",
          rawValue: cIdCard,
          type: "FIELD_MISPLACED",
          message: "「身份证号」列内为 11 位手机号，已归位到联系电话字段",
        });
      } else if (looksBankCard(cIdCard)) {
        if (!cBank) {
          cBank = cIdCard;
          flags.push("银行卡号填写在「身份证号」列，已按内容归位到银行卡账号字段");
          collector.add({
            row: r,
            name,
            field: "idCardNo",
            rawValue: cIdCard,
            type: "FIELD_MISPLACED",
            message: "「身份证号」列内为银行卡号，已归位到银行卡账号字段",
          });
        } else {
          collector.add({
            row: r,
            name,
            field: "idCardNo",
            type: "OTHER",
            message: "「身份证号」列内容为银行卡号，但银行卡账号字段已有值，未做覆盖",
          });
        }
      } else if (cIdCard) {
        collector.add({
          row: r,
          name,
          field: "idCardNo",
          type: "OTHER",
          message: `「身份证号」列内容无法识别为身份证或银行卡（长度 ${cIdCard.length}），未做迁移`,
        });
      }
    } else if (looksIdCard(cIdCard)) {
      idCard = cIdCard;
      if (looksIdCard(cPhone)) {
        // 电话列也是同一张身份证号（重复值）→ 电话定为空，不沿用循环的 keep-raw 值
        phoneDecided = true;
        collector.add({
          row: r,
          name,
          field: "phone",
          type: "FIELD_MISPLACED",
          message: "「联系电话」列内为身份证号，与身份证号字段重复，已忽略该电话值",
        });
      }
    } else if (cIdCard) {
      idCard = cIdCard; // 原样保留，仅标记
      if (looksMobile(cIdCard)) {
        flags.push("「身份证号」列内容疑似手机号");
        collector.add({
          row: r,
          name,
          field: "idCardNo",
          type: "INVALID_ID",
          message: "「身份证号」列内容为 11 位手机号格式，已原样保留在身份证号字段，请人工核对",
        });
      } else if (looksBankCard(cIdCard)) {
        collector.add({
          row: r,
          name,
          field: "idCardNo",
          type: "INVALID_ID",
          message: `「身份证号」列内容为 ${cIdCard.length} 位数字（疑似银行卡号），已原样保留，请人工核对`,
        });
      } else {
        collector.add({
          row: r,
          name,
          field: "idCardNo",
          type: "INVALID_ID",
          message: `身份证号长度 ${cIdCard.length} 位（非标准 18 位），已按字符串原样保留`,
        });
      }
    }

    if (!looksIdCard(cPhone) && cPhone) {
      // ⚠️ 2026-11-26 修：digitsOnly 后不是合法 11 位手机号时保留原文
      //    （如「做了3天就走了」），不只剩一个「3」（罗龙平行 192 实测）。
      phone = normalizePhoneKeepRaw(phoneRaw);
      phoneDecided = true;
      if (phone === cPhone) {
        if (!looksMobile(cPhone) && cPhone.length > 11) {
          collector.add({
            row: r,
            name,
            field: "phone",
            type: "OTHER",
            message: `联系电话长度为 ${cPhone.length} 位（非 11 位手机号），已按字符串原样保留`,
          });
        }
      } else {
        // 2026-11-29 S1f/S1：message 里不得拼原始号码（IssueCollector 只脱敏 rawValue，
        // 不处理 message）；rawValue 传脱敏后的值。
        const maskedPhone = safeRawValue(null, phoneRaw) ?? "";
        collector.add({
          row: r,
          name,
          field: "phone",
          rawValue: maskedPhone,
          rawValueIsSafe: true,
          type: "INVALID_PHONE",
          message: `联系电话原文「${maskedPhone}」不是合法 11 位手机号，已保留原文，请人工核对`,
        });
      }
    } else if (phoneRaw && !cPhone) {
      // 电话列是纯文本、无任何数字（如「无法适应 已离职」）：
      // 值本身由 3.5 循环的 keep-raw 保留（phoneDecided 为 false，不覆盖），
      // 这里只记一条 issue（罗龙平行 198 实测：旧逻辑连 issue 都没有）。
      // 2026-11-29 S1f/S1：同上，message 与 rawValue 均用脱敏后的值（纯文本原样保留）。
      const maskedPhone = safeRawValue(null, phoneRaw) ?? "";
      collector.add({
        row: r,
        name,
        field: "phone",
        rawValue: maskedPhone,
        rawValueIsSafe: true,
        type: "INVALID_PHONE",
        message: `联系电话原文「${maskedPhone}」不是合法 11 位手机号，已保留原文，请人工核对`,
      });
    }

    // 银行卡列填的是银行名称 → 归位到开户行
    if (bankColRaw && !looksBankCard(bankColRaw) && looksBankName(bankColRaw)) {
      if (!cBankBranch) {
        cBankBranch = bankColRaw;
        cBank = null;
        flags.push("银行名称填写在「银行卡账号」列，已按内容归位到开户行字段");
        collector.add({
          row: r,
          name,
          field: "bankAccountNo",
          rawValue: bankColRaw,
          type: "FIELD_MISPLACED",
          message: "「银行卡账号」列内容为银行/支行名称，已归位到开户行字段；银行卡号缺失",
        });
      } else {
        cBank = null;
        collector.add({
          row: r,
          name,
          field: "bankAccountNo",
          rawValue: bankColRaw,
          type: "FIELD_MISPLACED",
          message: "「银行卡账号」列内容为银行名称，开户行字段已有值，未做覆盖",
        });
      }
    } else if (bankColRaw && !looksBankCard(bankColRaw)) {
      // ⚠️ 2026-11-26 修：非 12–19 位数字的银行卡原文按原文保留
      //    （与 issue 文案「已原样保留」一致；旧逻辑只留 digits，文本信息会丢）。
      cBank = bankColRaw.trim();
      collector.add({
        row: r,
        name,
        field: "bankAccountNo",
        rawValue: bankColRaw,
        type: "OTHER",
        message: "「银行卡账号」列内容非纯数字，未识别为银行卡号，已原样保留",
      });
      flags.push("银行卡账号为非数字内容");
    }

    if (idCard && RE_ID18.test(idCard) && !isValidIdChecksum(idCard)) {
      collector.add({
        row: r,
        name,
        field: "idCardNo",
        type: "INVALID_ID",
        message: "身份证号校验位不通过（GB 11643 加权校验），已原样保留，请人工核对",
      });
    }
    if (!idCard) {
      collector.add({
        row: r,
        name,
        field: "idCardNo",
        type: "MISSING_ID",
        message: "身份证号为空，去重将回退到「姓名+入职日期」策略",
      });
    }

    // ---------- 3.2 日期 ----------
    const hireRaw = read(3);
    let hireDate = parseDateIso(hireRaw);
    if (hireRaw && !hireDate) {
      collector.add({
        row: r,
        name,
        field: "hireDate",
        rawValue: hireRaw,
        type: "INVALID_DATE",
        message: "入职时间无法解析为标准日期，已置空但原文保留在异常明细中",
      });
    } else if (hireDate && (Number(hireDate.slice(0, 4)) < 1990 || Number(hireDate.slice(0, 4)) > 2100)) {
      collector.add({
        row: r,
        name,
        field: "hireDate",
        rawValue: hireRaw,
        type: "INVALID_DATE",
        message: `入职时间「${hireRaw}」明显超出合理范围（疑似 Excel 序列号误填），已原样保留，请人工核对`,
      });
      flags.push(`入职日期异常（${hireRaw}）`);
    }

    // ⚠️ 2026-11-24 修：原表只有 45 列、无「薪资待遇」列，面试时间在 28 列（旧版误读 29 列）。
    const interviewRaw = read(28);
    const interviewDate = parseDateIso(interviewRaw);
    if (interviewRaw && !interviewDate) {
      collector.add({
        row: r,
        name,
        field: "interviewDate",
        rawValue: interviewRaw,
        type: "INVALID_DATE",
        message: "面试时间无法解析为标准日期，已置空但原文保留在异常明细中",
      });
    }

    // ---------- 3.3 离职信息与状态 ----------
    // ⚠️ 2026-11-24 修：原表只有 45 列、无「薪资待遇」列，离职原因在 25 列、
    //    备注（离职日期）在 26 列（旧版误读 26/27 列，离职原因读进了备注文本）。
    const resignRawText = read(26);
    const resignReason = read(25);
    const resignDate = parseDateIso(resignRawText);

    const rosterKey = `${name}|${hireDate ?? ""}`;
    const st = deriveStatus(
      {
        rowNo: r,
        name,
        hireDate,
        resignDate,
        resignDateRaw: resignRawText,
        resignReason,
        inActiveRoster: rosterActive.has(rosterKey),
        inResignedRoster: rosterResigned.has(rosterKey),
      },
      collector
    );
    flags.push(...st.flags);

    // ---------- 3.4 年龄 ----------
    // ⚠️ 2026-11-24 修：原表只有 45 列、无「薪资待遇」列，年龄在 27 列（旧版误读 28 列）。
    const ageRaw = read(27);
    let age: number | null = null;
    if (ageRaw) {
      const n = Number(ageRaw.replace(/[^\d]/g, ""));
      if (Number.isFinite(n) && n > 0 && n < 120) age = n;
    }

    // ---------- 3.5 组装标准化记录（覆盖 45 列） ----------
    const values: Record<string, string | number | null> = {};
    for (const spec of STORED_SPECS) {
      if (spec.col === 0) continue; // 派生字段稍后填
      const raw = read(spec.col);
      switch (spec.kind) {
        case "idcard":
          values[spec.field] = normalizeIdCard(raw);
          break;
        case "digits":
          if (spec.field === "bankAccountNo") {
            // 银行卡号由 3.1 的内容识别逻辑覆盖（values.bankAccountNo 稍后被覆写），
            // 这里只做占位，不额外记 issue。
            values[spec.field] = digitsOnly(raw);
          } else {
            // 手机号字段（phone / emergencyPhone1 / emergencyPhone2）：
            // 合法 11 位手机号取纯数字，否则保留原文（2026-11-26 修）。
            // phone 本身稍后会被 3.1 的归位结果覆写、3.1 也已记过 issue，
            // 这里只给紧急电话记 issue，避免同一行重复记两条。
            // ⚠️ 无任何数字的纯文本（如紧急电话列填了人名「父亲」）也要记 issue：
            //    digitsOnly 为空不代表值合法，只代表值里没数字。
            values[spec.field] = normalizePhoneKeepRaw(raw);
            if (spec.field !== "phone" && raw) {
              const kept = values[spec.field];
              if (kept !== null && kept !== undefined && !looksMobile(String(kept))) {
                // 2026-11-29 S1f/S1：紧急电话的 message 与 rawValue 均用脱敏后的值。
                const maskedRaw = safeRawValue(null, raw) ?? "";
                collector.add({
                  row: r,
                  name,
                  field: spec.field,
                  rawValue: maskedRaw,
                  rawValueIsSafe: true,
                  type: "INVALID_PHONE",
                  message: `「${spec.label}」原文「${maskedRaw}」不是合法 11 位手机号，已保留原文，请人工核对`,
                });
              }
            }
          }
          break;
        case "date":
          values[spec.field] = parseDateIso(raw);
          break;
        case "int": {
          const n = Number((raw ?? "").replace(/[^\d.-]/g, ""));
          values[spec.field] = raw && Number.isFinite(n) ? Math.trunc(n) : null;
          break;
        }
        default:
          values[spec.field] = raw;
      }
    }
    // 覆盖经过「内容识别归位」处理的字段
    // （phone 只有 3.1 已决定时才覆盖；否则沿用 3.5 循环的 keep-raw 值，
    //  见 phoneDecided 注释 —— 电话列无数字的文本行不能写成 null）
    values.idCardNo = idCard;
    if (phoneDecided) values.phone = phone;
    values.bankAccountNo = cBank;
    values.bankBranch = cBankBranch;
    values.hireDate = hireDate;
    values.interviewDate = interviewDate;
    values.resignDate = resignDate;
    values.resignDateRaw = resignRawText;
    values.resignReason = resignReason;
    values.age = age;
    values.ageRaw = ageRaw;
    // 派生字段
    values.gender = genderFromIdCard(idCard);
    values.status = st.status;

    const seqNoNum = seqRaw ? Number(seqRaw.replace(/[^\d]/g, "")) : NaN;

    // ---------- 3.6 字段值域校验（2026-11-29 M-3：防列错位回退） ----------
    // 命中即记 ERROR、跳过该行；循环结束后若有任何命中，整次解析失败，
    // 导入中止，防止一次重导入把人工修正（如南昌3店左移修复）原样覆盖回去。
    const domainProblems = checkFieldDomain(values);
    if (domainProblems.length > 0) {
      domainViolations.push({ row: r, name, problems: domainProblems });
      collector.add({
        row: r,
        name,
        field: "dormitory",
        type: "FIELD_DOMAIN_VIOLATION",
        severity: "ERROR",
        message: `第 ${r} 行「${name}」字段值域违规，疑似列错位，已阻断导入：${domainProblems.join("；")}。请先修正源文件对应行再重新导入（切勿直接重导，否则会把已修正的数据覆盖回去）。`,
      });
      continue;
    }

    rows.push({
      rowNo: r,
      seqNo: Number.isFinite(seqNoNum) ? seqNoNum : null,
      name,
      idCardKey: idCard && RE_ID18.test(idCard) ? idCard : null,
      storeNameRaw: values.storeNameRaw as string | null,
      jobGradeRaw: values.jobGradeRaw as string | null,
      hireDate,
      status: st.status,
      resignDate,
      phone,
      values,
      dataFlags: flags,
    });
  }

  // ---- 3.7 值域违规处理（2026-11-29 M-3 + S1 人工放行） ----
  if (domainViolations.length > 0) {
    if (opts?.allowMisaligned) {
      // M2：放行上限——错位行占比超过 5% 时拒绝放行（文件整体有问题，不是零星错位），
      // 必须先修正源文件；放行只适用于少量坏行。此检查放在 parser 层，CLI 与预览
      // 两条路径都受保护，不得只在 CLI 里拦。
      const dataRows = Math.max(1, lastRow - FIRST_DATA_ROW + 1);
      const violationRatio = domainViolations.length / dataRows;
      if (violationRatio > 0.05) {
        return {
          ...emptyResult(
            `字段值域校验失败：${domainViolations.length} 行疑似列错位（占比 ${(violationRatio * 100).toFixed(1)}%，超过 5% 上限），拒绝放行。请先修正源文件。`
          ),
          totalRows: dataRows,
          validRows: rows.length,
          skippedRows: skipped.length,
          domainSkipped: domainViolations.length,
          issues: collector.issues,
          skipped,
          rosterActive,
          rosterResigned,
          headerMap,
          domainViolations,
        };
      }
      // 人工确认放行：违规行已在 3.6 被跳过（不在 rows 里），解析继续；
      // 违规明细留在 issues 与 domainViolations 里，调用方必须向用户明示。
      collector.add({
        row: null,
        field: "dormitory",
        type: "FIELD_DOMAIN_VIOLATION",
        severity: "WARN",
        message: `人工放行：${domainViolations.length} 行错位行已被跳过（未导入），其余行正常解析。被跳过的行号：${domainViolations.map((v) => v.row).join("、")}。`,
      });
    } else {
      // 默认：命中即阻断。顶层错误只给总数（M3：33 行全列出来约 4380 字符过长），
      // 逐行明细在 domainViolations / issues 里，调用方负责打印“坏行提示”。
      // m1：阻断返回也要带真实行数（之前 emptyResult 的 totalRows/validRows 全是 0）。
      // S1f/M3：skippedRows 与 domainSkipped 都显式设置，不得留 0（之前 skippedRows=0
      // 但 skipped.length=82，自相矛盾）。
      return {
        ...emptyResult(
          `字段值域校验失败：${domainViolations.length} 行疑似列错位，已阻断导入。`
        ),
        totalRows: Math.max(0, lastRow - FIRST_DATA_ROW + 1),
        validRows: rows.length,
        skippedRows: skipped.length,
        domainSkipped: domainViolations.length,
        issues: collector.issues,
        skipped,
        rosterActive,
        rosterResigned,
        headerMap,
        domainViolations,
      };
    }
  }

  // ---- 4. 源数据缺失（SOURCE_MISSING）：与「系统应有但为空」区分开 ----
  const withoutDept = rows.filter((r) => !r.values.departmentNameRaw).length;
  if (withoutDept > 0) {
    collector.add({
      row: null,
      field: "departmentNameRaw",
      rawValue: `${withoutDept} 人`,
      rawValueIsSafe: true,
      type: "SOURCE_MISSING",
      message: `Excel「数据库」Sheet 未提供「部门」列：${withoutDept} 名员工的部门归属属于【源数据未采集】，不计为业务错误，也不应显示为「数据缺失待修复」。如需部门，请用「部门自动归属」按规则生成推荐。`,
    });
  }

  return {
    ok: true,
    sheetName: DB_SHEET,
    totalRows: Math.max(0, lastRow - FIRST_DATA_ROW + 1),
    validRows: rows.length,
    skippedRows: skipped.length,
    domainSkipped: domainViolations.length,
    rows,
    issues: collector.issues,
    skipped,
    rosterActive,
    rosterResigned,
    headerMap,
    domainViolations,
  };
}

/**
 * 「运营部 / 运营部离职」Sheet —— 只取工作电话与户籍地址（2026-11-26 新增）
 *
 * 背景：导入只读「数据库」表，从不读这两个表，所以 Employee.workPhone /
 * householdAddress 全是空，导出运营部表这两列全空白。运营部的工作电话只存在
 * 于这两个表里（数据库表没有这一列），必须单独读。
 *
 * 列（与 lib/excel-export-service.ts 的 STAFF_COLUMNS 一致，按实测列序号）：
 *   3 入职时间、5 姓名、13 身份证号、14 联系电话、15 工作电话、16 户籍地址
 * 表头在第 1 行，数据从第 2 行起。无姓名的行跳过。
 *
 * ⚠️ 运营部离职表第 9/10 列虽然表头写「劳动合同 / 备注（薪资）」，实际填的是
 *    紧急联系人姓名+电话（人工表就是这样记的）—— 这里**不读**这两列，
 *    只取工作电话（15 列）与户籍地址（16 列），别的不碰。
 * 工作电话走 normalizePhoneKeepRaw（合法手机号取纯数字，否则保留原文）。
 */
export interface OpsContactRow {
  sheet: "运营部" | "运营部离职";
  /** Excel 原始行号 */
  rowNo: number;
  name: string;
  /** 18 位规范身份证（可用于匹配）；非 18 位时为 null */
  idCardKey: string | null;
  /** 原始身份证值（normalizeIdCard 后） */
  idCardRaw: string | null;
  /** 入职日期 ISO（YYYY-MM-DD），用于多候选时消歧 */
  hireDate: string | null;
  workPhone: string | null;
  householdAddress: string | null;
}

export function parseOpsSheets(wb: ExcelJS.Workbook): OpsContactRow[] {
  const out: OpsContactRow[] = [];
  for (const sheet of ["运营部", "运营部离职"] as const) {
    const ws = wb.getWorksheet(sheet);
    if (!ws) continue;
    for (let r = 2; r <= ws.rowCount; r++) {
      const read = (col: number): string | null => {
        const cell = ws.getCell(r, col);
        if (isSlaveMergedCell(cell)) return null;
        return readCellValue(cell.value, typeof cell.text === "string" ? cell.text : undefined);
      };
      const name = read(5);
      if (!name) continue;
      const idRaw = normalizeIdCard(read(13));
      out.push({
        sheet,
        rowNo: r,
        name,
        idCardKey: idRaw && RE_ID18.test(idRaw) ? idRaw : null,
        idCardRaw: idRaw,
        hireDate: parseDateIso(read(3)),
        workPhone: normalizePhoneKeepRaw(read(15)),
        householdAddress: read(16),
      });
    }
  }
  return out;
}

/** 从文件路径解析（正式导入脚本用） */
export async function parseFile(filePath: string): Promise<ParseResult> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  return parseWorkbook(wb);
}

/** 从内存 Buffer 解析（导入预览用） */
export async function parseBuffer(
  buffer: Buffer,
  opts?: { allowMisaligned?: boolean }
): Promise<ParseResult> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  return parseWorkbook(wb, opts);
}

/** 记录 → 可直接写入 Prisma 的日期对象（UTC 零点） */
export function recordDate(iso: string | null): Date | null {
  return dateFromIso(iso);
}

/** 字段中文名 */
export function labelOf(field: string): string {
  return SPEC_BY_FIELD.get(field)?.label ?? field;
}
