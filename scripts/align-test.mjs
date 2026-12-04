/**
 * 导出对齐回归测试：社保总名单的行号直配（2026-12-01 修）
 *
 * 背景：11-30 姓名匹配改版后，alignToOriginalOrder 第 ④ 步“姓名单独不取，
 * 留空”。社保行没有入职日期/身份证/电话可匹配，于是 67 行模板行全留空、
 * 67 条库记录全追加到模板行之后——导出表的社保人写在 69–135 行，
 * 2–68 行全空（2026-12-01 导出实测，1306 导出亦然）。
 * 修法：社保导出传 matchSourceRow: true（社保模板 = 导入源文件，
 * 模板行号 = 条目 sourceRowNo，1:1 精确直配，与数据库表同一机制）。
 *
 * 2026-12-02 复查跟进（OpenCode 复查 7cd3667，S1–S4）：
 * S1 写回按原行号（resolveWriteTargets，与 ②/③ 分支同一口径），不再按序号写；
 * S2 行号在同名桶里找不到时，全库唯一对上该行号的记录也取（改名后仍能直配）；
 * S3 补 SI-06/07/08/09，锁住写回行号、改名直配、追加行号与 split 行防串位；
 * S4 导出报告写空行数与追加数（代码侧，见 lib/excel-export-service.ts 社保分支）。
 * 另：夹具人名改用甲/乙/丙（S9，此前用的曾锐/张海祥/王威是真实员工姓名）。
 *
 * 运行：npm run test:align   （纯单元，不连数据库、不碰生产数据）
 */
import assert from "node:assert";
import ExcelJS from "exceljs";

// 项目无 "type":"module"，tsx 把 .ts 按 CJS 解析，静态具名 import 取不到具名导出；
// 改用动态 import()（与 tenure-test.mjs / masking-test.mjs 同一可行模式）。
const { alignToOriginalOrder, resolveWriteTargets, readOriginalOrder } = await import(
  "../lib/excel-export-service.ts"
);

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

/** 社保风格的模板行：只有行号 + 姓名，没有入职日期/身份证/电话 */
const tpl = (row, name) => ({ row, name, hireDate: "", idCard: "", phone: "" });
/** 社保风格的库记录：姓名 + sourceRowNo（导入时记的社保表行号） */
const rec = (sourceRowNo, name) => ({ sourceRowNo, name });

check("SI-01", "matchSourceRow 时模板行与记录 1:1 对齐，不追加", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙"), tpl(4, "丙")],
    [rec(2, "甲"), rec(3, "乙"), rec(4, "丙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1]?.sourceRowNo, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 4);
});

check("SI-02", "不传 matchSourceRow 时姓名单独不取：全留空再追加（锁住旧 bug 的表现）", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙")],
    [rec(2, "甲"), rec(3, "乙")]
  );
  assert.strictEqual(aligned.length, 4);
  assert.strictEqual(aligned[0], null);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 2);
  assert.strictEqual(aligned[3]?.sourceRowNo, 3);
});

check("SI-03", "源行号对不上的记录不抢别人的行，只追加到末尾", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙")],
    [rec(2, "甲"), rec(3, "乙"), rec(9, "新人")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1]?.sourceRowNo, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 9);
});

check("SI-04", "同名两行各取各的行号记录，不串位", () => {
  const aligned = alignToOriginalOrder(
    [tpl(5, "张三"), tpl(6, "张三")],
    [rec(5, "张三"), rec(6, "张三")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 2);
  assert.strictEqual(aligned[0]?.sourceRowNo, 5);
  assert.strictEqual(aligned[1]?.sourceRowNo, 6);
});

check("SI-05", "模板行在库里没记录时留空，其他行照常对齐", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "已删"), tpl(4, "丙")],
    [rec(2, "甲"), rec(4, "丙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 4);
});

check("SI-06", "S1：模板中间有空行时写回仍按原行号，不按序号（2,3,5,6 不写成 2,3,4,5）", () => {
  const template = [tpl(2, "甲"), tpl(3, "乙"), tpl(5, "丙"), tpl(6, "丁")];
  const aligned = alignToOriginalOrder(
    template,
    [rec(2, "甲"), rec(3, "乙"), rec(5, "丙"), rec(6, "丁")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 4);
  assert.strictEqual(aligned[2]?.sourceRowNo, 5);
  assert.deepStrictEqual(resolveWriteTargets(template, aligned.length, 2), [2, 3, 5, 6]);
});

check("SI-07", "S2：库记录改名后仍按行号直配（甲→甲生），不传 flag 时仍留空", () => {
  const aligned = alignToOriginalOrder([tpl(2, "甲")], [rec(2, "甲生")], {
    matchSourceRow: true,
  });
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[0]?.name, "甲生");
  const withoutFlag = alignToOriginalOrder([tpl(2, "甲")], [rec(2, "甲生")]);
  assert.strictEqual(withoutFlag.length, 2);
  assert.strictEqual(withoutFlag[0], null);
  assert.strictEqual(withoutFlag[1]?.sourceRowNo, 2);
});

check("SI-08", "S1：系统里新增的条目（sourceRowNo 5001+）追加到最后一行之后", () => {
  const template = [tpl(2, "甲"), tpl(3, "乙")];
  const aligned = alignToOriginalOrder(
    template,
    [rec(2, "甲"), rec(3, "乙"), rec(5001, "新人")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 5001);
  assert.deepStrictEqual(resolveWriteTargets(template, aligned.length, 2), [2, 3, 4]);
});

check("SI-09", "S2：两条记录共用一个源行号（split 行）时不猜——同名取同名，无同名留空", () => {
  // 同名桶里有该行号 → 取同名那条，另一条追加到末尾（不进模板行）
  const named = alignToOriginalOrder(
    [tpl(2, "甲")],
    [rec(2, "甲"), rec(2, "乙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(named.length, 2);
  assert.strictEqual(named[0]?.name, "甲");
  assert.strictEqual(named[1]?.name, "乙");
  // 桶里没有该名、行号又不唯一 → 留空，两条都不抢
  const unnamed = alignToOriginalOrder(
    [tpl(2, "丙")],
    [rec(2, "甲"), rec(2, "乙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(unnamed.length, 3);
  assert.strictEqual(unnamed[0], null);
});

check("SI-10", "M1：行号对上的记录名字仍在模板里（行号错位/孪生）时不取，宁可两行都空", () => {
  // 模板第 2 行写甲、第 3 行写乙；库里 sourceRowNo 2 的记录却叫乙（行号已错位）
  // ——若按行号硬取，乙会被写进甲的行、整块顺着错位；M1 要求两行都留空
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙")],
    [rec(2, "乙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0], null);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 2);
  assert.strictEqual(aligned[2]?.name, "乙");
});

check("SI-11", "2026-12-02 对比：魏祖凯三行同名同入职同身份证，三段任职各分一段，不重复、不取在职记录", () => {
  // 模板三行一模一样（人工把第一段入职日期抄了三遍）；库里三段已离职 + 一条在职无入职日期
  const ent = (row) => ({
    row,
    name: "魏祖凯",
    hireDate: "2021-06-26",
    idCard: "110101199001011234",
    phone: "13532322412",
  });
  const emp = (sourceRowNo, status, hireDate, phone) => ({
    sourceRowNo,
    name: "魏祖凯",
    status,
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "110101199001011234",
    phone,
  });
  const aligned = alignToOriginalOrder(
    [ent(169), ent(525), ent(943)],
    [
      emp(352, "RESIGNED", "2021-06-26", "13532322412"),
      emp(709, "RESIGNED", "2022-05-01", "13532322412"),
      emp(1127, "RESIGNED", "2023-12-24", "13433005324"),
      emp(2048, "ACTIVE", null, "15243902015"),
    ],
    {
      reuseExhausted: true,
      onlyStatuses: ["RESIGNED"],
      append: (r) => String(r.status) === "RESIGNED",
    }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 352);
  assert.strictEqual(aligned[1]?.sourceRowNo, 709);
  assert.strictEqual(aligned[2]?.sourceRowNo, 1127);
  assert.notStrictEqual(aligned[2], aligned[1]);
});

check("SI-12", "2026-12-02 对比：袁斯荣两行重复，同身份证只剩在职记录时不取，复用已离职那段", () => {
  const ent = (row) => ({
    row,
    name: "袁斯荣",
    hireDate: "2020-07-02",
    idCard: "360121199811201210",
    phone: "15270849570",
  });
  const aligned = alignToOriginalOrder(
    [ent(52), ent(144)],
    [
      {
        sourceRowNo: 235,
        name: "袁斯荣",
        status: "RESIGNED",
        hireDate: new Date("2020-07-02T00:00:00.000Z"),
        idCardNo: "360121199811201210",
        phone: "15270849570",
      },
      {
        sourceRowNo: 327,
        name: "袁斯荣",
        status: "ACTIVE",
        hireDate: null,
        idCardNo: "360121199811201210",
        phone: "15270849570",
      },
    ],
    {
      reuseExhausted: true,
      onlyStatuses: ["RESIGNED"],
      append: (r) => String(r.status) === "RESIGNED",
    }
  );
  assert.strictEqual(aligned.length, 2);
  assert.strictEqual(aligned[0]?.sourceRowNo, 235);
  assert.strictEqual(aligned[1]?.sourceRowNo, 235);
  assert.strictEqual(aligned[1], aligned[0]);
});

check("SI-13", "读原表：身份证/电话互换行，身份证取电话列的值，电话取身份证列的值", () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("离职");
  // 表头第 2 行，数据第 3 行；姓名列 5、入职列 3、身份证列 6、电话列 7
  ws.getRow(3).getCell(5).value = "袁斯荣";
  ws.getRow(3).getCell(3).value = "2020-07-02";
  ws.getRow(3).getCell(6).value = "15270849570"; // 身份证列里是手机号
  ws.getRow(3).getCell(7).value = "360121199811201210"; // 电话列里是身份证
  const entries = readOriginalOrder(ws, 5, 2, 3, 6);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].idCard, "360121199811201210");
  assert.strictEqual(entries[0].phone, "15270849570");
  assert.strictEqual(entries[0].hireDate, "2020-07-02");
});

check("SI-14", "2026-12-03 对比复核：葛伊明两行重复 + 一行认领后一段，步骤②不许偷认领的段", () => {
  // 模板 R57/R119 两行一模一样（入职 2020-05-10，互换行）；R1403 认领 2026-03-05 那段。
  // 库里 2020-05-10 已离职、2021-08-26 在职、2026-03-05 已离职。
  // 无 guard 时 R119 经 ② 取走 2026-03-05 那段，R1403 整行空白。
  const ent = (row, hireDate) => ({
    row,
    name: "葛伊明",
    hireDate,
    idCard: "36240119950111443X",
    phone: hireDate === "2020-05-10" ? "18038269642" : "13479684828",
  });
  const emp = (sourceRowNo, status, hireDate) => ({
    sourceRowNo,
    name: "葛伊明",
    status,
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "36240119950111443X",
    phone: hireDate === "2020-05-10" ? "18038269642" : "13479684828",
  });
  const aligned = alignToOriginalOrder(
    [ent(57, "2020-05-10"), ent(119, "2020-05-10"), ent(1403, "2026-03-05")],
    [
      emp(240, "RESIGNED", "2020-05-10"),
      emp(302, "ACTIVE", "2021-08-26"),
      emp(1586, "RESIGNED", "2026-03-05"),
    ],
    {
      reuseExhausted: true,
      onlyStatuses: ["RESIGNED"],
      append: (r) => String(r.status) === "RESIGNED",
    }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 240);
  assert.strictEqual(aligned[1]?.sourceRowNo, 240); // 复用第一段，不偷 R1403 的段
  assert.strictEqual(aligned[1], aligned[0]);
  assert.strictEqual(aligned[2]?.sourceRowNo, 1586); // R1403 认领的段各回各行
});

check("SI-15", "2026-12-03 对比复核：陈岩松两行重复 + 两行各认领一段，步骤②多条候选剩 1 条未认领也不取", () => {
  // 模板 R606/R810 两行一模一样（入职 2023-04-09）；R1132 认领 2025-04-30，R1393 认领 2026-04-14。
  // 库里四段已离职同身份证。筛后计数会让 R810 取走无认领的 2024-02-29 那段（错）；
  // 有入职日期的行用否决式：候选 3 条不唯一 → 走复用。
  const ent = (row, hireDate, phone) => ({
    row,
    name: "陈岩松",
    hireDate,
    idCard: "420222200603249459",
    phone,
  });
  const emp = (sourceRowNo, hireDate, phone) => ({
    sourceRowNo,
    name: "陈岩松",
    status: "RESIGNED",
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "420222200603249459",
    phone,
  });
  const aligned = alignToOriginalOrder(
    [
      ent(606, "2023-04-09", "15671754791"),
      ent(810, "2023-04-09", "15671754791"),
      ent(1132, "2025-04-30", "18666481663"),
      ent(1393, "2026-04-14", "18666481663"),
    ],
    [
      emp(790, "2023-04-09", "15671754791"),
      emp(994, "2024-02-29", "18666481663"),
      emp(1316, "2025-04-30", "18666481663"),
      emp(1576, "2026-04-14", "18666481663"),
    ],
    {
      reuseExhausted: true,
      onlyStatuses: ["RESIGNED"],
      append: (r) => String(r.status) === "RESIGNED",
    }
  );
  assert.strictEqual(aligned.length, 5); // 无认领的 2024-02-29 那段追加到表后，不丢
  assert.strictEqual(aligned[0]?.sourceRowNo, 790);
  assert.strictEqual(aligned[1]?.sourceRowNo, 790); // 复用第一段，不取 2024-02-29
  assert.strictEqual(aligned[1], aligned[0]);
  assert.strictEqual(aligned[2]?.sourceRowNo, 1316);
  assert.strictEqual(aligned[3]?.sourceRowNo, 1576);
  assert.strictEqual(aligned[4]?.sourceRowNo, 994); // 追加的正是 2024-02-29 那段
});

check("SI-16", "2026-12-03 对比复核：杨兆健无入职日期无身份证只剩电话，筛掉认领的取剩下那条", () => {
  // 数据库 R1687 无入职日期、无身份证、只有电话；R532 认领 2022-06-25，R1706 认领 2026-04-08。
  // 候选 2015（无入职日期）与 1657（2026-04-08，被 R1706 认领）电话相同。
  // 无入职日期的行 ②/③ 是主匹配：筛掉认领的再数唯一，取 2015。
  const aligned = alignToOriginalOrder(
    [
      { row: 532, name: "杨兆健", hireDate: "2022-06-25", idCard: "441523200210155512", phone: "13719558671" },
      { row: 1687, name: "杨兆健", hireDate: "", idCard: "", phone: "13719558671" },
      { row: 1706, name: "杨兆健", hireDate: "2026-04-08", idCard: "441523200210155512", phone: "13719558671" },
    ],
    [
      { sourceRowNo: 532, name: "杨兆健", status: "RESIGNED", hireDate: new Date("2022-06-25T00:00:00.000Z"), idCardNo: "441523200210155512", phone: "13719558671", importBatch: true },
      { sourceRowNo: 1686, name: "杨兆健", status: "ACTIVE", hireDate: null, idCardNo: null, phone: "13719558671", importBatch: true },
      { sourceRowNo: 1705, name: "杨兆健", status: "ACTIVE", hireDate: new Date("2026-04-08T00:00:00.000Z"), idCardNo: "441523200210155512", phone: "13719558671", importBatch: true },
    ],
    {
      reuseExhausted: true,
      matchSourceRow: true,
      append: (r) => !r.importBatch,
    }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 532);
  assert.strictEqual(aligned[1]?.sourceRowNo, 1686);
  assert.strictEqual(aligned[2]?.sourceRowNo, 1705);
});

check("SI-17", "2026-12-03 用户定：刘超勇离职重复行改回复用（forceReuseNames 跳过 ②/③），魏祖凯式分段不动", () => {
  // 模板 R56/R567 两行一模一样（入职 2020-03-15）；库里两段已离职 + 两条在职 twin。
  // 不加例外时 R567 经 ② 取 2023-04-01 那段（与魏祖凯同理）；加例外后跳过 ②/③，
  // 复用 2020-03-15 那段，跟人工表一样。
  const ent = (row) => ({
    row,
    name: "刘超勇",
    hireDate: "2020-03-15",
    idCard: "110101199001010000",
    phone: "13000000000",
  });
  const emp = (sourceRowNo, status, hireDate) => ({
    sourceRowNo,
    name: "刘超勇",
    status,
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "110101199001010000",
    phone: "13000000000",
    importBatch: true,
  });
  const opts = (force) => ({
    reuseExhausted: true,
    onlyStatuses: ["RESIGNED"],
    append: (r) => !r.importBatch && String(r.status) === "RESIGNED",
    ...(force ? { forceReuseNames: new Set(["刘超勇"]) } : {}),
  });
  const rows = [
    emp(239, "RESIGNED", "2020-03-15"),
    emp(751, "RESIGNED", "2023-04-01"),
    emp(64, "ACTIVE", "2024-09-22"),
    emp(2072, "ACTIVE", "2024-09-22"),
  ];
  const distributed = alignToOriginalOrder([ent(56), ent(567)], rows, opts(false));
  assert.strictEqual(distributed.length, 2);
  assert.strictEqual(distributed[0]?.sourceRowNo, 239);
  assert.strictEqual(distributed[1]?.sourceRowNo, 751); // 无例外：各分一段
  const reused = alignToOriginalOrder([ent(56), ent(567)], rows, opts(true));
  assert.strictEqual(reused.length, 2);
  assert.strictEqual(reused[0]?.sourceRowNo, 239);
  assert.strictEqual(reused[1]?.sourceRowNo, 239); // 有例外：复用第一段
  assert.strictEqual(reused[1], reused[0]);
});

check("SI-18", "2026-12-03 用户定：邹旭敏离职重复行改回复用（forceReuseNames 跳过 ②/③）", () => {
  // 模板 R822/R1128 两行一模一样（入职 2023-07-01）；库里两段已离职 + 一条在职。
  const ent = (row) => ({
    row,
    name: "邹旭敏",
    hireDate: "2023-07-01",
    idCard: "430528200508171311",
    phone: "18512094536",
  });
  const emp = (sourceRowNo, status, hireDate) => ({
    sourceRowNo,
    name: "邹旭敏",
    status,
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "430528200508171311",
    phone: "18512094536",
    importBatch: true,
  });
  const opts = (force) => ({
    reuseExhausted: true,
    onlyStatuses: ["RESIGNED"],
    append: (r) => !r.importBatch && String(r.status) === "RESIGNED",
    ...(force ? { forceReuseNames: new Set(["邹旭敏"]) } : {}),
  });
  const rows = [
    emp(1006, "RESIGNED", "2023-07-01"),
    emp(1312, "RESIGNED", "2025-02-25"),
    emp(1688, "ACTIVE", "2026-03-27"),
  ];
  const distributed = alignToOriginalOrder([ent(822), ent(1128)], rows, opts(false));
  assert.strictEqual(distributed.length, 2);
  assert.strictEqual(distributed[0]?.sourceRowNo, 1006);
  assert.strictEqual(distributed[1]?.sourceRowNo, 1312); // 无例外：各分一段
  const reused = alignToOriginalOrder([ent(822), ent(1128)], rows, opts(true));
  assert.strictEqual(reused.length, 2);
  assert.strictEqual(reused[0]?.sourceRowNo, 1006);
  assert.strictEqual(reused[1]?.sourceRowNo, 1006); // 有例外：复用第一段
  assert.strictEqual(reused[1], reused[0]);
});

check("SI-19", "2026-12-03 OpenCode 复查 b69197a SEVERE：forceReuseNames 的人入职日期空白时，没有种子不能跳过 ②/③——首行经 ② 取到并成种子，重复行复用", () => {
  // 模板两行都没有入职日期（① 跑不了）；库里只有 1 条同身份证已离职记录。
  // 修前：两行都跳过 ②/③、无种子可复用 → 全空。修后：首行经 ② 取到并成种子，
  // 重复行复用同一条。
  const ent = (row) => ({
    row,
    name: "甲",
    hireDate: "",
    idCard: "110000200001010001",
    phone: "13812345678",
  });
  const emp = (sourceRowNo, status) => ({
    sourceRowNo,
    name: "甲",
    status,
    hireDate: null,
    idCardNo: "110000200001010001",
    phone: "13812345678",
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    onlyStatuses: ["RESIGNED"],
    append: (r) => !r.importBatch && String(r.status) === "RESIGNED",
    forceReuseNames: new Set(["甲"]),
  };
  const rows = [emp(100, "RESIGNED")];
  const aligned = alignToOriginalOrder([ent(10), ent(20)], rows, opts);
  assert.strictEqual(aligned.length, 2);
  assert.strictEqual(aligned[0]?.sourceRowNo, 100);
  assert.strictEqual(aligned[1]?.sourceRowNo, 100);
  assert.strictEqual(aligned[1], aligned[0]);
});

check("SI-20", "2026-12-04 用户定：刘超勇运营部行，两条完全相同的在职记录（重复导入）取 id 最小的一条，不留空", () => {
  // 模板运营部 R8 只有一行（刘超勇，入职 2024-09-22）；库里两条在职记录除 id/源行号/
  // 导入批次等内部字段外全同（id 62 与 2007，门店都是运营部）。旧逻辑：① 多条且身份证/
  // 电话分不出 → ②/③ pickUnique 多条 → 留空。修后：候选在身份证/电话/门店/状态上
  // 完全相同 → 取 id 最小的一条。输入顺序故意打乱，取到的仍应是 id 62。
  const ent = {
    row: 8,
    name: "刘超勇",
    hireDate: "2024-09-22",
    idCard: "110101199001010000",
    phone: "13000000000",
  };
  const emp = (id, sourceRowNo, status, hireDate, storeId) => ({
    id,
    sourceRowNo,
    name: "刘超勇",
    status,
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "110101199001010000",
    phone: "13000000000",
    storeId,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [
    emp(2007, 2072, "ACTIVE", "2024-09-22", 37),
    emp(62, 64, "ACTIVE", "2024-09-22", 37),
    emp(233, 239, "RESIGNED", "2020-03-15", 25),
  ];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0]?.id, 62);
  // 两行模板行：第一行取 id 62，第二行取剩下那条 id 2007（显示内容相同）。
  const aligned2 = alignToOriginalOrder([ent, { ...ent, row: 9 }], rows, opts);
  assert.strictEqual(aligned2.length, 2);
  assert.strictEqual(aligned2[0]?.id, 62);
  assert.strictEqual(aligned2[1]?.id, 2007);
});

check("SI-21", "2026-12-04：同名同入职同身份证同电话但门店不同时仍留空（两段任职，不猜）", () => {
  // 两条记录除门店外全同，但一家东城景湖春天店、一家厚街中心大道店，
  // 是两段任职不是重复导入 → 不取，宁可留空。
  const ent = {
    row: 183,
    name: "李平",
    hireDate: "2025-01-01",
    idCard: "430922200406159681",
    phone: "19168788543",
  };
  const emp = (id, sourceRowNo, status, hireDate, storeId) => ({
    id,
    sourceRowNo,
    name: "李平",
    status,
    hireDate: hireDate ? new Date(hireDate + "T00:00:00.000Z") : null,
    idCardNo: "430922200406159681",
    phone: "19168788543",
    storeId,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [
    emp(2009, 135, "ACTIVE", "2025-01-01", 5),
    emp(132, 1239, "ACTIVE", "2025-01-01", 15),
  ];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0], null);
});

check("SI-22", "2026-12-04 OpenCode 复查：同名同入职同身份证同电话同门店同状态，但银行卡号不同时仍留空", () => {
  // 两条候选除银行卡号外全同：显示内容会不一样 → 不能取，宁可留空。
  // （银行卡号是虚构的测试值。）
  const ent = {
    row: 8,
    name: "刘超勇",
    hireDate: "2024-09-22",
    idCard: "110101199001010000",
    phone: "13000000000",
  };
  const emp = (id, sourceRowNo, bankAccountNo) => ({
    id,
    sourceRowNo,
    name: "刘超勇",
    status: "ACTIVE",
    hireDate: new Date("2024-09-22T00:00:00.000Z"),
    idCardNo: "110101199001010000",
    phone: "13000000000",
    storeId: 37,
    bankAccountNo,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [
    emp(62, 64, "6211111111111111111"),
    emp(2007, 2072, "6222222222222222222"),
  ];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0], null);
});

check("SI-23", "2026-12-04 OpenCode 复查：身份证是“没找到”时仍留空（归一后为空，不能证明是同一人）", () => {
  // 两条候选身份证都是“没找到”（normalizeIdCard 后为空），不能证明是同一人 → 不取。
  // 模板行的身份证经 readOriginalOrder 归一后也是 ""。
  const ent = {
    row: 8,
    name: "刘超勇",
    hireDate: "2024-09-22",
    idCard: "",
    phone: "13000000000",
  };
  const emp = (id, sourceRowNo) => ({
    id,
    sourceRowNo,
    name: "刘超勇",
    status: "ACTIVE",
    hireDate: new Date("2024-09-22T00:00:00.000Z"),
    idCardNo: "没找到",
    phone: "13000000000",
    storeId: 37,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [emp(62, 64), emp(2007, 2072)];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0], null);
});

check("SI-24", "2026-12-04 改（用户定：刘超勇一条在运营部、一条只在数据库）：同名同入职同身份证同电话同门店，仅状态不同时按本表状态取，不留空", () => {
  // 两条候选除状态外全同（一条在职、一条离职/仅数据库），同名同入职日期不可能是
  // 两段任职（两段入职日期必不同），只是重复档案被改了状态 → 按本表状态取。
  // 旧断言（留空）是错的：对账把重复条标 RESIGNED/CANDIDATE 后，运营部 R8
  // 会被留空，用户已明确要刘超勇在运营部。
  const ent = {
    row: 8,
    name: "刘超勇",
    hireDate: "2024-09-22",
    idCard: "110101199001010000",
    phone: "13000000000",
  };
  const emp = (id, sourceRowNo, status) => ({
    id,
    sourceRowNo,
    name: "刘超勇",
    status,
    hireDate: new Date("2024-09-22T00:00:00.000Z"),
    idCardNo: "110101199001010000",
    phone: "13000000000",
    storeId: 37,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    onlyStatuses: ["ACTIVE"],
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [emp(62, 64, "ACTIVE"), emp(2007, 2072, "RESIGNED")];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0]?.id, 62);
});

check("SI-26", "2026-12-04 用户定：刘超勇重复条已是 CANDIDATE（仅数据库），运营部行仍取 ACTIVE 的 id 62", () => {
  const ent = {
    row: 8,
    name: "刘超勇",
    hireDate: "2024-09-22",
    idCard: "110101199001010000",
    phone: "13000000000",
  };
  const emp = (id, sourceRowNo, status) => ({
    id,
    sourceRowNo,
    name: "刘超勇",
    status,
    hireDate: new Date("2024-09-22T00:00:00.000Z"),
    idCardNo: "110101199001010000",
    phone: "13000000000",
    storeId: 37,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    onlyStatuses: ["ACTIVE"],
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [emp(62, 64, "ACTIVE"), emp(2007, 2072, "CANDIDATE")];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0]?.id, 62);
  // 反向：运营部离职行（onlyStatuses RESIGNED）取不到 ACTIVE，只能取 RESIGNED；
  // 本例两条都不是 RESIGNED → 不取（刘超勇本就不在人工表运营部离职里）。
  const optsLz = { ...opts, onlyStatuses: ["RESIGNED"] };
  const alignedLz = alignToOriginalOrder([ent], rows, optsLz);
  assert.strictEqual(alignedLz.length, 1);
  assert.strictEqual(alignedLz[0], null);
});

check("SI-25", "2026-12-04 OpenCode 复查：同名同入职同身份证同电话同门店同状态，仅参保日期不同时仍留空", () => {
  // 两条候选仅 insuredDate 不同（社保表写出该字段）→ 显示内容会不一样 → 不取。
  const ent = {
    row: 8,
    name: "刘超勇",
    hireDate: "2024-09-22",
    idCard: "110101199001010000",
    phone: "13000000000",
  };
  const emp = (id, sourceRowNo, insuredDate) => ({
    id,
    sourceRowNo,
    name: "刘超勇",
    status: "ACTIVE",
    hireDate: new Date("2024-09-22T00:00:00.000Z"),
    idCardNo: "110101199001010000",
    phone: "13000000000",
    storeId: 37,
    insuredDate: insuredDate ? new Date(insuredDate + "T00:00:00.000Z") : null,
    importBatch: true,
  });
  const opts = {
    reuseExhausted: true,
    append: (r) => !r.importBatch && String(r.status) === "ACTIVE",
  };
  const rows = [emp(62, 64, "2024-10-01"), emp(2007, 2072, "2024-11-01")];
  const aligned = alignToOriginalOrder([ent], rows, opts);
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0], null);
});

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
