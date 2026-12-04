/**
 * 脱敏兜底合成测试（2026-11-29 S1f2 复核跟进）
 *
 * 锁定 lib/excel-import/issue.ts 里 safeRawValue 的兜底脱敏行为：
 *   - 任何写入 ImportIssue.rawValue 的值都先过 safeRawValue；
 *   - 字段名不明时，内容像身份证 / 手机号 / 银行卡也要脱敏，不能漏网；
 *   - 明文（关系词、日期、短数字）不能被误伤。
 *
 * 背景：S1f2 人工复核发现 INVALID_PHONE 的 message/rawValue 曾明文泄露
 * 手机号（20 处），修复后真实文件实测 0 泄露；但复核人没直接看到
 * 10–15 位数字串与带分隔符号码那两条兜底正则，要求补永久合成测试，
 * 防止以后改正则又漏网。
 *
 * 运行：npm run test:masking   （纯单元，不连数据库、不碰生产数据）
 */
import assert from "node:assert";

// 项目无 "type":"module"，tsx 把 .ts 按 CJS 解析，静态具名 import 取不到具名导出；
// 改用动态 import()（与 tenure-test.mjs 同一可行模式）解构出全部导出。
const { safeRawValue, IssueCollector } = await import(
  "../lib/excel-import/issue.ts"
);
const { maskObject, SENSITIVE_SET } = await import("../lib/mask.ts");
const { SENSITIVE_FIELDS } = await import("../lib/constants.ts");

let pass = 0;
let fail = 0;
const failures = [];
function check(id, title, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${id} ${title}`);
  } catch (e) {
    fail++;
    failures.push(`${id} ${title} —— ${e.message}`);
    console.log(`  ✗ ${id} ${title} —— ${e.message}`);
  }
}

/** 断言：输出里不含原文，且不含 10 位以上的连续数字串 */
function assertNoLeak(out, original, label) {
  assert.ok(out !== null, `${label}：不应返回 null`);
  assert.ok(!out.includes(original), `${label}：原文未脱敏：${out}`);
  const run = /\d{10,}/.exec(out);
  assert.ok(!run, `${label}：仍有 10 位以上数字串残留：${out}`);
}

// ---- 手机号与畸形号段（10–15 位数字串） ----
check("M-01", "11 位手机号脱敏为 138****5678", () => {
  assert.strictEqual(safeRawValue(null, "13812345678"), "138****5678");
});
check("M-02", "10 位畸形号脱敏（S1f 补的下限）", () => {
  assert.strictEqual(safeRawValue(null, "1234567890"), "123****7890");
});
check("M-03", "12 位长串脱敏", () => {
  assert.strictEqual(safeRawValue(null, "123456789012"), "123****9012");
});
check("M-04", "15 位长串脱敏", () => {
  assert.strictEqual(safeRawValue(null, "123456789012345"), "123****2345");
});

// ---- 身份证（18 位，优先于银行卡） ----
check("M-05", "18 位身份证脱敏为 3607**********4317", () => {
  assert.strictEqual(
    safeRawValue(null, "360731200310294317"),
    "3607**********4317"
  );
});
check("M-06", "18 位身份证末位 X 同样脱敏", () => {
  assert.strictEqual(
    safeRawValue(null, "36073120031029431X"),
    "3607**********431X"
  );
});

// ---- 银行卡（16–19 位） ----
check("M-07", "16 位银行卡脱敏为 **** **** **** 7890", () => {
  assert.strictEqual(
    safeRawValue(null, "6222021234567890"),
    "**** **** **** 7890"
  );
});
check("M-08", "19 位银行卡不泄露原文", () => {
  // 19 位串先命中 18 位身份证正则（顺序在银行卡之前），形状按身份证掩码；
  // 这里只锁定“不泄露”这一条，不锁定掩码形状。
  const out = safeRawValue(null, "6222021234567890123");
  assertNoLeak(out, "6222021234567890123", "19 位卡号");
});

// ---- 带分隔符的手机号 ----
check("M-09", "138-1234-5678（横杠分隔）脱敏", () => {
  assert.strictEqual(safeRawValue(null, "138-1234-5678"), "138****5678");
});
check("M-10", "138 1234 5678（空格分隔）脱敏", () => {
  assert.strictEqual(safeRawValue(null, "138 1234 5678"), "138****5678");
});

// ---- 混合文本与明文不误伤 ----
check("M-11", "明文“无法适应 已离职”原样保留", () => {
  assert.strictEqual(safeRawValue(null, "无法适应 已离职"), "无法适应 已离职");
});
check("M-12", "一句话里手机号与身份证同时脱敏", () => {
  const out = safeRawValue(
    null,
    "联系电话 13812345678，身份证 360731200310294317"
  );
  assert.ok(out.includes("138****5678"), `手机号未脱敏：${out}`);
  assert.ok(out.includes("3607**********4317"), `身份证未脱敏：${out}`);
  assertNoLeak(out, "13812345678", "混合句手机号");
  assertNoLeak(out, "360731200310294317", "混合句身份证");
});
check("M-13", "日期 2026-11-29 不被误伤", () => {
  assert.strictEqual(safeRawValue(null, "2026-11-29"), "2026-11-29");
});
check("M-14", "9 位短数字串不动（低于 10 位下限）", () => {
  assert.strictEqual(safeRawValue(null, "123456789"), "123456789");
});

// ---- 空值与字段指定路径 ----
check("M-15", "null / undefined / 空串返回 null", () => {
  assert.strictEqual(safeRawValue(null, null), null);
  assert.strictEqual(safeRawValue(null, undefined), null);
  assert.strictEqual(safeRawValue(null, ""), null);
});
check("M-16", "指定敏感字段时按字段脱敏（phone / idCardNo）", () => {
  assert.strictEqual(safeRawValue("phone", "13812345678"), "138****5678");
  assert.strictEqual(
    safeRawValue("idCardNo", "360731200310294317"),
    "3607**********4317"
  );
});

// ---- IssueCollector：写库前的最后一道关 ----
check("M-17", "IssueCollector.add 会把 rawValue 里的手机号脱敏", () => {
  const c = new IssueCollector();
  c.add({
    row: 2088,
    name: "徐奇",
    field: "laborContract",
    rawValue: "18970433257",
    type: "FIELD_DOMAIN_VIOLATION",
    message: "劳动合同字段疑似错位",
  });
  assert.strictEqual(c.issues.length, 1);
  assert.strictEqual(c.issues[0].rawValue, "189****3257");
  assertNoLeak(c.issues[0].rawValue, "18970433257", "collector rawValue");
});
check("M-18", "rawValueIsSafe 时明文原样保留（S1f 的刻意设计）", () => {
  const c = new IssueCollector();
  c.add({
    row: 1,
    name: "罗龙平",
    field: "phone",
    rawValue: "无法适应 已离职",
    rawValueIsSafe: true,
    type: "INVALID_PHONE",
    message: "手机号非合法 11 位",
  });
  assert.strictEqual(c.issues[0].rawValue, "无法适应 已离职");
});

check("M-19", "2026-12-03 全功能测试 B1：maskObject 不传字段列表时对主要敏感字段全量脱敏（列表接口用；集合现为 11 个字段，本用例覆盖其中 8 个）", () => {
  // 注意：测试值必须是虚构的——真实身份证/手机号绝不能写进测试文件（仓库是公开的）。
  const row = {
    name: "甲",
    idCardNo: "110101199001011234",
    phone: "13812345678",
    emergencyPhone1: "13987654321",
    emergencyPhone2: "13611112222",
    bankAccountNo: "6222021234567890123",
    currentAddress: "北京市朝阳区某某路 1 号",
    salaryTerms: "底薪 5000 + 提成",
    firstMonthGuarantee: "保底 6000",
  };
  const out = maskObject(row);
  assert.strictEqual(out.name, "甲");
  assert.strictEqual(out.idCardNo, "1101**********1234");
  assert.strictEqual(out.phone, "138****5678");
  assert.strictEqual(out.emergencyPhone1, "139****4321");
  assert.strictEqual(out.emergencyPhone2, "136****2222");
  assert.strictEqual(out.bankAccountNo, "**** **** **** 0123");
  assert.strictEqual(out.currentAddress, "北京市朝阳区***");
  assert.strictEqual(out.salaryTerms, "***");
  assert.strictEqual(out.firstMonthGuarantee, "***");
  // 完整值一个都不剩
  for (const leak of ["110101199001011234", "13812345678", "13987654321", "6222021234567890123", "朝阳区某某路"]) {
    assert.ok(!JSON.stringify(out).includes(leak), `泄露：${leak}`);
  }
});

check("M-20", "2026-12-03 OpenCode 复查 N1：workPhone / householdAddress 也在脱敏集合里", () => {
  const out = maskObject({ workPhone: "13987654321", householdAddress: "北京市朝阳区某某路 1 号", name: "甲" });
  assert.strictEqual(out.workPhone, "139****4321");
  assert.strictEqual(out.householdAddress, "北京市朝阳区***");
  assert.strictEqual(out.name, "甲");
});

check("M-21", "2026-12-03 OpenCode 复查 R4：constants.SENSITIVE_FIELDS 全部在 mask.SENSITIVE_SET 里，两边不再漂移", () => {
  const missing = [...SENSITIVE_FIELDS].filter((f) => !SENSITIVE_SET.has(f));
  assert.deepStrictEqual(missing, [], `constants 有、mask 没有：${missing.join(", ")}`);
  const extra = [...SENSITIVE_SET].filter((f) => !SENSITIVE_FIELDS.includes(f));
  assert.deepStrictEqual(extra, [], `mask 有、constants 没有：${extra.join(", ")}`);
});

console.log("─".repeat(70));
console.log(`✅ 通过 ${pass} / ${pass + fail}${fail ? `   ❌ 失败 ${fail}` : ""}`);
if (fail > 0) {
  console.log("失败项：\n  " + failures.join("\n  "));
  process.exit(1);
}
