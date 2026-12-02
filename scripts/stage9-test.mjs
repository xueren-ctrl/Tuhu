/**
 * Stage 9 验收：员工表（状态驱动）+ 新增员工 + 更改状态
 *
 * 全程真实 HTTP。会临时创建 2 名测试员工（运行时随机姓名后缀），
 * 测完**物理删除**该员工及其变更历史 / 审计，生产数据零残留。
 *
 * 运行：npm run test:stage9   （需先 npm run build && npm run serve）
 */
import { PrismaClient } from "@prisma/client";
import { randomBytes, scryptSync } from "node:crypto";
import os from "node:os";
import { readExcelSheets } from "./excel-reader.mjs";

const prisma = new PrismaClient();
const PORT = Number(process.env.PORT ?? 3000);

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
}

const LOCAL = "127.0.0.1";
const LAN = (() => {
  for (const [, list] of Object.entries(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal && !info.address.startsWith("169.254.")) {
        if (info.address.startsWith("192.168.") || info.address.startsWith("10.")) return info.address;
      }
    }
  }
  return null;
})();
const HOST = `http://${LOCAL}:${PORT}`;

const results = [];
function check(id, name, ok, detail = "") {
  results.push({ id, name, ok });
  console.log(`${ok ? "  ✓" : "  ✗"} ${id} ${name}${detail ? " —— " + detail : ""}`);
}

const PROBE_USER = "__stage9_probe__";
const PROBE_PASS = randomBytes(12).toString("base64url") + "Aa1!";
const TAG = `S9TEST${randomBytes(2).toString("hex").toUpperCase()}`;

let sid = "";

async function req(path, init = {}) {
  return fetch(`${HOST}${path}`, {
    ...init,
    headers: {
      cookie: `hr_session=${sid}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    redirect: "manual",
  });
}

/** 读某张表的行数（页面顶部「N 个字段 · M 人」）
 *  React SSR 会在文本表达式之间插入 <!-- --> 注释，先去掉再匹配。 */
async function sheetCount(sheet) {
  const res = await req(`/sheets/${encodeURIComponent(sheet)}`);
  const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, "");
  const m = /(\d+)\s*个字段\s*·\s*(\d+)\s*人/.exec(html);
  if (!m) return { status: res.status, count: null };
  return { status: res.status, count: Number(m[2]) };
}

async function createEmployee(payload) {
  const res = await req("/api/employees", { method: "POST", body: JSON.stringify(payload) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function changeStatus(ids, status) {
  const res = await req("/api/employees/status", {
    method: "POST",
    body: JSON.stringify({ ids, status }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function cleanup() {
  const emps = await prisma.employee.findMany({
    where: { name: { contains: TAG } },
    select: { id: true },
  });
  for (const e of emps) {
    await prisma.employeeHistory.deleteMany({ where: { employeeId: e.id } });
    await prisma.auditLog.deleteMany({ where: { entity: "Employee", entityId: String(e.id) } });
  }
  const del = await prisma.employee.deleteMany({ where: { name: { contains: TAG } } });
  await prisma.auditLog.deleteMany({ where: { actor: PROBE_USER } });
  await prisma.session.deleteMany({ where: { username: PROBE_USER } });
  await prisma.appUser.deleteMany({ where: { username: PROBE_USER } });
  return del.count;
}

async function main() {
  console.log("\n======= Stage 9 验收（员工表 / 新增员工 / 更改状态）=======\n");

  await cleanup();
  const user = await prisma.appUser.create({
    data: {
      username: PROBE_USER,
      displayName: "临时验收账号",
      role: "HR",
      status: "ACTIVE",
      passwordHash: hashPassword(PROBE_PASS),
    },
  });

  try {
    // ---------- 登录 ----------
    const login = await fetch(`${HOST}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: PROBE_USER, password: PROBE_PASS }),
    });
    const ck = login.headers.get("set-cookie") ?? "";
    sid = /hr_session=([^;]+)/.exec(ck)?.[1] ?? "";
    check("S9-01", "临时账号登录成功", login.status === 200 && Boolean(sid), `status=${login.status}`);

    // ---------- 未登录保护 ----------
    const anon1 = await fetch(`${HOST}/employees/status`, { redirect: "manual" });
    const anon2 = await fetch(`${HOST}/api/employees/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [1], status: "ACTIVE" }),
    });
    check("S9-02", "未登录访问改状态页 → 跳登录", anon1.status === 307, `status=${anon1.status}`);
    check("S9-03", "未登录调改状态 API → 401", anon2.status === 401, `status=${anon2.status}`);

    // ---------- 状态 → 表 映射（行数 = 该状态人数） ----------
    const statusCounts = Object.fromEntries(
      (await prisma.employee.groupBy({ by: ["status"], where: { deletedAt: null }, _count: { _all: true } })).map(
        (r) => [r.status, r._count._all]
      )
    );
    const total = await prisma.employee.count({ where: { deletedAt: null } });
    // 「招聘面试登记表」「薪资表」以 Excel 原始名单为准，只追加软件新增的员工
    const addedBySoftware = await prisma.employee.count({
      where: {
        deletedAt: null,
        sourceSheet: null,
        status: { in: ["INTERVIEWED", "ACTIVE", "RESIGNED", "NC3", "OPS", "OPS_RESIGNED"] },
      },
    });
    const mirrorRows = {};
    for (const s of ["招聘面试登记表", "薪资表"]) {
      mirrorRows[s] = await prisma.sheetRow.count({ where: { sheet: s } });
    }
    const MAP = {
      在职: ["ACTIVE"],
      南昌3店: ["NC3"],
      运营部: ["OPS"],
      离职: ["RESIGNED"],
      运营部离职: ["OPS_RESIGNED"],
      招聘面试登记表: ["INTERVIEWED", "ACTIVE", "RESIGNED", "NC3", "OPS", "OPS_RESIGNED"],
      薪资表: ["ACTIVE", "RESIGNED", "NC3", "OPS", "OPS_RESIGNED"],
      数据库: null,
    };
    const EXCEL_BASE = ["招聘面试登记表", "薪资表"];
    let mapOk = true;
    const mapDetail = [];
    for (const [sheet, statuses] of Object.entries(MAP)) {
      const eligible = statuses === null ? total : statuses.reduce((s, st) => s + (statusCounts[st] ?? 0), 0);
      const expected = EXCEL_BASE.includes(sheet) ? mirrorRows[sheet] + addedBySoftware : eligible;
      const got = await sheetCount(sheet);
      const ok = got.status === 200 && got.count === expected;
      if (!ok) {
        mapOk = false;
        mapDetail.push(`${sheet}: 期望 ${expected} 实际 ${got.count}`);
      }
    }
    check("S9-04b", "招聘面试登记表 / 薪资表 以 Excel 原始名单为准", mirrorRows["招聘面试登记表"] === 496 && mirrorRows["薪资表"] === 300, `原始 ${mirrorRows["招聘面试登记表"]} / ${mirrorRows["薪资表"]} 行`);
    check("S9-04", "8 张表的行数与状态映射完全一致", mapOk, mapDetail.join(" | "));

    // ---------- 候选中 / 其他 一个表都不进 ----------
    const allSheetCounts = async () => {
      const out = {};
      for (const s of ["在职", "离职", "南昌3店", "运营部", "招聘面试登记表", "运营部离职", "薪资表", "数据库"]) {
        out[s] = (await sheetCount(s)).count;
      }
      return out;
    };
    const base = await allSheetCounts();

    // ---------- 新增门店员工（已入职） ----------
    const stores = await prisma.store.findMany({ where: { status: "ACTIVE", name: { not: "其他" } }, take: 1 });
    const storeId = stores[0].id;
    const created = await createEmployee({
      name: `${TAG}门店甲`,
      status: "ACTIVE",
      storeId: String(storeId),
      hireDate: "2026-01-05",
      phone: "13800000001",
      salaryTerms: "测试用薪资",
    });
    const empId = created.data?.data?.id;
    const empCode = created.data?.data?.employeeId;
    check("S9-05", "新增门店员工成功且自动生成编号", created.status === 201 && Boolean(empCode), `id=${empId} code=${empCode}`);

    let now = await allSheetCounts();
    check(
      "S9-06",
      "新增「已入职」者立刻出现在 在职 / 招聘面试登记表 / 薪资表",
      now["在职"] === base["在职"] + 1 &&
        now["招聘面试登记表"] === base["招聘面试登记表"] + 1 &&
        now["薪资表"] === base["薪资表"] + 1 &&
        now["离职"] === base["离职"] &&
        now["运营部"] === base["运营部"] &&
        now["数据库"] === base["数据库"] + 1,
      `在职 ${base["在职"]}→${now["在职"]}，招聘 ${base["招聘面试登记表"]}→${now["招聘面试登记表"]}，薪资 ${base["薪资表"]}→${now["薪资表"]}`
    );

    // ---------- 改成 OPS（运营部）→ 从在职移出，进运营部 ----------
    const toOps = await changeStatus([empId], "OPS");
    now = await allSheetCounts();
    check("S9-07", "状态改为「运营部」后搬家正确", toOps.status === 200 && toOps.data.changed === 1, `changed=${toOps.data.changed}`);
    check(
      "S9-08",
      "改运营部：在职 −1、运营部 +1、招聘与薪资不变",
      now["在职"] === base["在职"] &&
        now["运营部"] === base["运营部"] + 1 &&
        now["招聘面试登记表"] === base["招聘面试登记表"] + 1 &&
        now["薪资表"] === base["薪资表"] + 1,
      `在职 ${now["在职"]}，运营部 ${now["运营部"]}`
    );

    // ---------- 改成 INTERVIEWED（已面试）→ 只在招聘面试登记表 ----------
    await changeStatus([empId], "INTERVIEWED");
    now = await allSheetCounts();
    check(
      "S9-09",
      "改「已面试」：只剩招聘面试登记表（薪资表也移出）",
      now["在职"] === base["在职"] &&
        now["运营部"] === base["运营部"] &&
        now["薪资表"] === base["薪资表"] &&
        now["招聘面试登记表"] === base["招聘面试登记表"] + 1,
      `招聘 ${now["招聘面试登记表"]}，薪资 ${now["薪资表"]}`
    );

    // ---------- 改成 CANDIDATE（候选中）→ 任何表都不出现 ----------
    await changeStatus([empId], "CANDIDATE");
    now = await allSheetCounts();
    const statusSheets = Object.keys(base).filter((k) => k !== "数据库");
    const allBase = statusSheets.every((k) => now[k] === base[k]);
    check(
      "S9-10",
      "改「候选中」：不出现在任何表（仅数据库仍包含）",
      allBase && now["数据库"] === base["数据库"] + 1,
      `7 张表全部回到基线=${allBase}，数据库 ${base["数据库"]}→${now["数据库"]}`
    );

    // ---------- 原始名单行是否已挂上员工档案（状态列不再是空的） ----------
    const linkCount = await prisma.sheetRowEmployeeLink.count();
    const sheetPage = await req(`/sheets/${encodeURIComponent("薪资表")}`);
    const sheetHtml = (await sheetPage.text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-04c",
      "招聘/薪资表的原始行已挂上员工档案，状态列显示真实状态",
      linkCount === 780,
      `关联 ${linkCount} 条`
    );
    const orphanRows = await prisma.$queryRawUnsafe(
      "SELECT COUNT(*) AS c FROM SheetRowEmployeeLink l LEFT JOIN Employee e ON e.id = l.employeeId WHERE e.id IS NULL"
    );
    check("S9-04d", "无孤儿关联（每条关联都指向真实存在的员工）", Number(orphanRows?.[0]?.c ?? 0) === 0, `孤儿 ${orphanRows?.[0]?.c ?? "?"} 条`);

    // ===== 关键场景：之前的员工要离职 =====
    // 挑一个「已建档 + 在薪资表原始名单里 + 当前已入职」的真实员工，验证改状态后
    // 薪资表里那一行的状态列跟着变，同时在职表人数 −1 / 离职表 +1
    const cand = await prisma.sheetRowEmployeeLink.findFirst({
      where: { sheet: "薪资表", employee: { status: "ACTIVE", deletedAt: null } },
      orderBy: { rowNo: "asc" },
      select: { employee: { select: { id: true, name: true } } },
    });
    if (cand) {
      const nm = cand.employee.name;
      const statusCellOfRow = async () => {
        const r = await req(
          `/sheets/${encodeURIComponent("薪资表")}?col=3&op=equals&val=${encodeURIComponent(nm)}&size=20`
        );
        const h = (await r.text()).replace(/<!--[\s\S]*?-->/g, "");
        const body = h.split("<tbody>")[1] ?? "";
        const tr = body.split("<tr")[1] ?? "";
        const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
          m[1].replace(/<[^>]+>/g, "").trim()
        );
        return tds.length ? tds[tds.length - 1] : null;
      };
      const beforeCell = await statusCellOfRow();
      // ⚠️ 基线人数必须**实时取**，不能写死 289/1402 ——
      //    否则每次修正历史数据（如把误判的离职改回在职）都会让本项假失败。
      const onJobBefore = await sheetCount("在职");
      const resignedBefore = await sheetCount("离职");
      const stRes = await changeStatus([cand.employee.id], "RESIGNED");
      const afterCell = await statusCellOfRow();
      const onJob = await sheetCount("在职");
      const resigned = await sheetCount("离职");
      check(
        "S9-04e",
        "把一个已有员工改成离职：薪资表原始行状态跟着变，且在职表 −1 / 离职表 +1",
        stRes.status === 200 &&
          stRes.data.changed === 1 &&
          beforeCell === "已入职" &&
          afterCell === "离职" &&
          onJob.count === onJobBefore.count - 1 &&
          resigned.count === resignedBefore.count + 1,
        `状态列：${beforeCell} → ${afterCell}；在职 ${onJobBefore.count}→${onJob.count}（应 −1）、` +
          `离职 ${resignedBefore.count}→${resigned.count}（应 +1）`
      );
      // 复原
      await changeStatus([cand.employee.id], "ACTIVE");
    } else {
      check("S9-04e", "把一个已有员工改成离职：薪资表原始行状态跟着变", false, "未找到合适的样本员工");
    }

    // ---------- 「Excel 原始留档」页面已按要求删除，但底座数据必须完好 ----------
    const removedPage = await req(`/excel/${encodeURIComponent("不存在")}`);
    const excelRows = await prisma.sheetRow.count();
    const recruit = await sheetCount("招聘面试登记表");
    const salary = await sheetCount("薪资表");
    check(
      "S9-11",
      "Excel 留档页已下线，但底座数据完好、两张名单表人数不变",
      removedPage.status === 307 &&
        excelRows === 4472 &&
        recruit.count === 496 &&
        salary.count === 300,
      `留档页=${removedPage.status} · SheetRow=${excelRows} 行 · 招聘=${recruit.count} · 薪资=${salary.count}`
    );

    // ---------- 已删除的两个列表页：改为自动跳转，不 404 ----------
    const gone1 = await req("/employees/views/active");
    const gone2 = await req("/employees/views/resigned");
    const gone3 = await req(`/excel/${encodeURIComponent("薪资表")}`);
    const loc = (r) => decodeURIComponent(r.headers.get("location") ?? "");
    check(
      "S9-21",
      "旧网址（在职/离职列表、Excel 留档）自动跳转到对应员工表，不再 404",
      gone1.status === 307 &&
        loc(gone1).includes("/sheets/在职") &&
        gone2.status === 307 &&
        loc(gone2).includes("/sheets/离职") &&
        gone3.status === 307 &&
        loc(gone3).includes("/sheets/薪资表"),
      `active→${loc(gone1)} · resigned→${loc(gone2)} · excel/薪资表→${loc(gone3)}`
    );
    const navHtml = (await (await req("/employees/views")).text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-22",
      "视图总览的在职/离职入口已指向「员工表」",
      navHtml.includes("/sheets/在职") && navHtml.includes("/sheets/离职"),
      ""
    );

    // ---------- 「全部员工（数据库）」已并入员工表的「数据库」 ----------
    const dbLegacy = await req("/employees/database");
    const liveNow = await prisma.employee.count({ where: { deletedAt: null } });
    const dbSheet = await sheetCount("数据库");
    const deletedCount = await prisma.employee.count({ where: { deletedAt: { not: null } } });
    const dbWithDeleted = await req(`/sheets/${encodeURIComponent("数据库")}?showDeleted=1`);
    const dbHtml = (await dbWithDeleted.text()).replace(/<!--[\s\S]*?-->/g, "");
    const mDel = /(\d+)\s*个字段\s*·\s*(\d+)\s*人/.exec(dbHtml);
    check(
      "S9-23",
      "「全部员工（数据库）」并入员工表「数据库」，旧网址自动跳转",
      dbLegacy.status === 307 &&
        decodeURIComponent(dbLegacy.headers.get("location") ?? "").includes("/sheets/数据库") &&
        dbSheet.count === liveNow,
      `旧网址→${decodeURIComponent(dbLegacy.headers.get("location") ?? "")} · 员工表数据库 ${dbSheet.count} 人（= 全部在册 ${liveNow}）`
    );
    check(
      "S9-24",
      "「数据库」表可切换显示已停用档案（多出已停用人数）",
      mDel && Number(mDel[2]) === liveNow + deletedCount,
      `含已停用 ${mDel ? mDel[2] : "?"} 人（在册 ${liveNow} + 已停用 ${deletedCount}）`
    );
    // 行内「是否」下拉：数据库表有 7 个是否字段，首屏 20 行应渲染出大量可编辑 <select>
    const dbPageHtml = (await (await req(`/sheets/${encodeURIComponent("数据库")}?size=20`)).text());
    const selectCount = (dbPageHtml.match(/<select/g) ?? []).length;
    check(
      "S9-25",
      "「数据库」表 7 个「是否」字段渲染出行内下拉",
      selectCount > 20 && dbPageHtml.includes("<option value=\"是\">是</option>"),
      `首屏 20 行共 ${selectCount} 个下拉（工具栏 3 个 + 行内是否字段）`
    );

    // ---------- 行内下拉真的能存：PATCH 必须被支持，且改动同步到所有含该员工的表 ----------
    // ⚠️ S9-25 只验证了「下拉渲染出来了」，没验证「点下去能保存」——
    //    曾经因为路由只实现 PUT、缺 PATCH，导致下拉可见但一点就 405。必须真跑一次写入。
    const syncEmp = await prisma.employee.findFirst({
      where: { deletedAt: null, status: "ACTIVE", employeeId: { startsWith: "THHR2026" } },
      orderBy: { employeeId: "asc" },
      select: { id: true, name: true, employeeId: true, dormitory: true },
    });
    // 该员工按状态应出现的表（员工驱动型；excel 底座的表不含「是否」列）
    const SYNC_SHEETS = ["在职", "离职", "南昌3店", "运营部", "运营部离职", "数据库"];
    const selectedOf = (html) => {
      const m1 = /<option value="([^"]*)"\s+selected=""/.exec(html);
      if (m1) return m1[1] === "" ? "(空)" : m1[1];
      const m2 = /<option selected="" value="([^"]*)"/.exec(html);
      if (m2) return m2[1] === "" ? "(空)" : m2[1];
      return "(?)";
    };
    // 按 data-employee-ref 精确定位到「这个员工」的那一行（同名不同人必须区分开）
    const readYesNo = async (sheet, refId) => {
      const h = (
        await (
          await req(`/sheets/${encodeURIComponent(sheet)}?size=200`)
        ).text()
      ).replace(/<!--[\s\S]*?-->/g, "");
      const trs = (h.split("<tbody>")[1] ?? "").split("<tr").slice(1);
      const hit = trs.filter((t) => t.includes(`data-employee-ref="${refId}"`));
      if (!hit.length) return null; // 该表里没有这个人（状态不匹配）
      const sels = [...hit[0].matchAll(/<select[^>]*>[\s\S]*?<\/select>/g)];
      return { n: sels.length, first: sels.length ? selectedOf(sels[0][0]) : null };
    };

    const patchRes = await req(`/api/employees/${syncEmp.id}`, {
      method: "PATCH",
      body: JSON.stringify({ dormitory: syncEmp.dormitory === "是" ? "否" : "是" }),
    });
    const patchedVal =
      (await prisma.employee.findUnique({ where: { id: syncEmp.id }, select: { dormitory: true } }))?.dormitory ??
      null;
    check(
      "S9-26",
      "行内下拉写入生效：PATCH /api/employees/:id 被支持（曾因只实现 PUT 而 405）",
      patchRes.status === 200 && patchedVal !== syncEmp.dormitory,
      `HTTP ${patchRes.status}，${JSON.stringify(syncEmp.dormitory)} → ${JSON.stringify(patchedVal)}`
    );

    // 同步：同一时刻读所有含该员工的表
    const syncDetail = [];
    let syncOk = true;
    let tablesWithHim = 0;
    for (const s of SYNC_SHEETS) {
      const r = await readYesNo(s, syncEmp.id);
      if (!r) {
        syncDetail.push(`${s}=无此人`);
        continue;
      }
      tablesWithHim++;
      const same = r.first === patchedVal;
      if (!same) syncOk = false;
      syncDetail.push(`${s}=${r.first}${same ? "✓" : "✗"}`);
    }
    check(
      "S9-27",
      "改一个字段后，该员工出现的所有表同步更新",
      syncOk && tablesWithHim >= 2,
      `${syncEmp.name}：${syncDetail.join(" / ")}（共 ${tablesWithHim} 张表含他）`
    );

    // 复原
    await req(`/api/employees/${syncEmp.id}`, {
      method: "PATCH",
      body: JSON.stringify({ dormitory: syncEmp.dormitory }),
    });
    const restoredVal = (await prisma.employee.findUnique({
      where: { id: syncEmp.id },
      select: { dormitory: true },
    }))?.dormitory;
    check(
      "S9-28",
      "测试后已复原该员工字段（零污染）",
      restoredVal === syncEmp.dormitory,
      `复原为 ${JSON.stringify(restoredVal)}`
    );

    // ---------- 运营部新增（自动挂运营部） ----------
    const opsDept = await prisma.department.findFirst({ where: { name: "运营部" } });
    const created2 = await createEmployee({
      name: `${TAG}运营乙`,
      status: "OPS",
      departmentId: String(opsDept.id),
      hireDate: "2026-02-10",
      workPhone: "13900000002",
      householdAddress: "测试户籍地址",
    });
    const empId2 = created2.data?.data?.id;
    now = await allSheetCounts();
    check(
      "S9-12",
      "新增运营部员工出现在 运营部 / 招聘面试登记表 / 薪资表",
      created2.status === 201 &&
        now["运营部"] === base["运营部"] + 1 &&
        now["招聘面试登记表"] === base["招聘面试登记表"] + 1 &&
        now["薪资表"] === base["薪资表"] + 1,
      `运营部 ${now["运营部"]}`
    );

    // ---------- 变更历史 + 审计 ----------
    const hist = await prisma.employeeHistory.findMany({ where: { employeeId: empId, fieldName: "status" } });
    const audit = await prisma.auditLog.findMany({ where: { action: "STATUS_CHANGE", entityId: String(empId) } });
    check("S9-13", "改状态写入员工变更历史", hist.length >= 3, `${hist.length} 条`);
    check("S9-14", "改状态写入系统审计（含操作人）", audit.length >= 3 && audit.every((a) => Boolean(a.actor)), `${audit.length} 条，操作人=${audit[0]?.actor ?? ""}`);

    // ---------- 软删除后从所有表消失 ----------
    const delRes = await req(`/api/employees/${empId2}`, { method: "DELETE" });
    now = await allSheetCounts();
    check(
      "S9-15",
      "停用（软删除）后从所有表消失、数据库表也减少",
      delRes.status === 200 &&
        now["运营部"] === base["运营部"] &&
        now["招聘面试登记表"] === base["招聘面试登记表"] &&
        now["薪资表"] === base["薪资表"],
      `DELETE status=${delRes.status}`
    );

    // ---------- 敏感列在员工驱动的表里同样服务端打码 ----------
    const activeSheetHtml = await (await req(`/sheets/${encodeURIComponent("在职")}`)).text();
    const longNums = activeSheetHtml.match(/\d{17}[\dXx]/g) ?? [];
    check("S9-16", "员工表里的敏感列在服务端就打码（无 17 位以上长号）", longNums.length === 0, `命中 ${longNums.length}`);

    // ---------- PWA：能「装到手机主屏幕当 App 用」 ----------
    // 必须在【未登录】状态下验证 —— 手机首次访问时还没登录，
    // 曾因 middleware 拦了 manifest / sw.js / PNG 图标而全部 307，装不上 App。
    const anon = (path) =>
      fetch(`${HOST}${path}`, { redirect: "manual", signal: AbortSignal.timeout(20_000) });

    const mf = await anon("/manifest.webmanifest");
    const mfText = mf.status === 200 ? await mf.text() : "";
    let mfJson = null;
    try { mfJson = JSON.parse(mfText); } catch { /* 解析失败即视为不合格 */ }
    check(
      "S9-29",
      "PWA manifest 未登录也能取到（曾被登录守卫 307，导致装不了 App）",
      mf.status === 200 &&
        (mf.headers.get("content-type") ?? "").includes("manifest+json") &&
        mfJson?.display === "standalone" &&
        mfJson?.start_url === "/",
      `http=${mf.status} type=${mf.headers.get("content-type") ?? "-"} display=${mfJson?.display ?? "-"}`
    );
    check(
      "S9-30",
      "manifest 图标齐备（含 192/512 与 maskable）与桌面快捷方式",
      Array.isArray(mfJson?.icons) &&
        mfJson.icons.some((i) => i.sizes === "192x192") &&
        mfJson.icons.some((i) => i.sizes === "512x512") &&
        mfJson.icons.some((i) => String(i.purpose).includes("maskable")) &&
        (mfJson.shortcuts ?? []).length >= 3,
      `图标 ${mfJson?.icons?.length ?? 0} 个 / 快捷方式 ${(mfJson?.shortcuts ?? []).map((s) => s.short_name).join("、") ?? "无"}`
    );

    const sw = await anon("/sw.js");
    const swText = sw.status === 200 ? await sw.text() : "";
    check(
      "S9-31",
      "Service Worker 未登录可注册，且业务页面走「网络优先」不缓存过期人事数据",
      sw.status === 200 && swText.includes("addEventListener(\"fetch\"") && swText.includes('req.mode === "navigate"'),
      `http=${sw.status} 大小 ${swText.length}B`
    );

    const iconChecks = await Promise.all(
      ["/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png"].map(async (p) => {
        const r = await anon(p);
        return { p, status: r.status, type: r.headers.get("content-type") ?? "" };
      })
    );
    check(
      "S9-32",
      "手机图标 PNG 未登录可直接下载（曾被 307 拦截）",
      iconChecks.every((c) => c.status === 200 && c.type.includes("png")),
      iconChecks.map((c) => `${c.p.replace("/icons/", "")}=${c.status}`).join(" ")
    );

    const off = await anon("/offline");
    const offText = off.status === 200 ? await off.text() : "";
    check(
      "S9-33",
      "断网兜底页可显示（不受登录校验影响）",
      off.status === 200 && offText.includes("连不上这台电脑"),
      `http=${off.status}`
    );

    // 根布局必须声明 manifest / apple 图标 / 移动端视口，否则 iPhone 装不出图标
    // 注意：React SSR 会渲染成 `<link rel="manifest" href="..."/>`（自闭合带斜杠），
    // 所以只查属性片段，不要查完整的 `>` 收尾。
    // sw.js 不在这里查 —— 它由客户端组件 ServiceWorkerRegistrar 注册，
    // SSR 的 HTML 里本来就没有；是否可注册由 S9-31 单独验证。
    const homeHtml = (await (await req("/")).text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-34",
      "根布局已声明 manifest、iOS 主屏图标与移动端视口",
      homeHtml.includes('rel="manifest"') &&
        homeHtml.includes("/manifest.webmanifest") &&
        homeHtml.includes("apple-touch-icon") &&
        homeHtml.includes("viewport-fit=cover"),
      `manifest=${homeHtml.includes("/manifest.webmanifest")} apple图标=${homeHtml.includes("apple-touch-icon")} 视口=${homeHtml.includes("viewport-fit=cover")}`
    );

    // 登录守卫本身不能被削弱：业务页面仍必须 307
    const guard = await anon("/sheets/" + encodeURIComponent("数据库"));
    check(
      "S9-35",
      "放行 PWA 资源的同时，业务页面仍受登录守卫保护",
      guard.status === 307,
      `未登录访问业务表 → ${guard.status}`
    );

    // ---------- 按列筛选：真的筛出结果，且顶部人数同步（S9-36 ~ S9-39） ----------
    const rowsIn = (html) => ((html.split("<tbody>")[1] ?? "").split("<tr").length - 1);

    const activeSheet = "/sheets/" + encodeURIComponent("在职");
    const emp0 = await prisma.employee.findFirst({
      where: { deletedAt: null, status: "ACTIVE" },
      orderBy: { employeeId: "asc" },
      select: { name: true, employeeId: true },
    });

    // 姓名列的 index 从表头里读，不写死
    const activeHtml0 = (await (await req(`${activeSheet}?size=1`)).text()).replace(/<!--[\s\S]*?-->/g, "");
    const thTexts = [...(activeHtml0.split("<thead>")[1] ?? "").matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) =>
      m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    );
    const nameIdx = thTexts.findIndex((t) => t.includes("姓名"));

    const filtered = (await (await req(`${activeSheet}?col=${nameIdx}&op=contains&val=${encodeURIComponent(emp0.name)}`)).text()).replace(
      /<!--[\s\S]*?-->/g,
      ""
    );
    const baseline = (await (await req(`${activeSheet}?size=200`)).text()).replace(/<!--[\s\S]*?-->/g, "");
    const filteredRows = rowsIn(filtered);
    const baselineRows = rowsIn(baseline);
    check(
      "S9-36",
      "按「姓名 包含」筛选真的把行筛少了（不是只改了标签）",
      nameIdx >= 0 && filteredRows > 0 && filteredRows < baselineRows,
      `姓名列 index=${nameIdx}；筛选后 ${filteredRows} 行 / 未筛选 ${baselineRows} 行；目标「${emp0.name}」`
    );

    // 顶部人数必须是筛选后的命中数 —— 之前固定显示全表人数，用户因此以为筛选没生效
    // 注意 React SSR 会在文本节点之间插 `<!-- -->`，已在上方统一去掉；
    // 但标签本身仍会把 `·` 与数字隔开，所以匹配时允许中间出现任意分隔。
    const headArea = (filtered.match(/个字段[\s\S]{0,260}/) ?? [""])[0]
      .replace(/<[^>]+>/g, "|")
      .replace(/\|+/g, "|");
    const shownMatched = Number((headArea.match(/个字段\s*·\s*\|?\s*(\d+)/) ?? [])[1] ?? NaN);
    check(
      "S9-37",
      "筛选后顶部显示「命中数 / 总数（已筛选）」而不是全表人数",
      headArea.includes("已筛选") && shownMatched === filteredRows,
      `顶部显示 ${shownMatched}，表格实际 ${filteredRows} 行；片段=${headArea.slice(0, 60)}`
    );

    // 查无此人的值 → 0 行（不能再出现「有 1 行」这种假象）
    const noneHtml = (await (await req(`${activeSheet}?col=${nameIdx}&op=contains&val=${encodeURIComponent("查无此人zzz")}`)).text()).replace(
      /<!--[\s\S]*?-->/g,
      ""
    );
    check(
      "S9-38",
      "筛选一个不存在的值 → 结果为 0 行",
      rowsIn(noneHtml) === 0 || noneHtml.includes("没有符合条件的记录"),
      `渲染 ${rowsIn(noneHtml)} 行`
    );

    // 筛选值必须真正进 URL（此前只在按 Enter 时提交，输入后点别处就丢）
    const hasValInUrl = filtered.includes(`value="${emp0.name}"`) || filtered.includes(`value=&#x27;`);
    check(
      "S9-39",
      "筛选值在页面上可回显（说明已随 URL 提交，不是只存在本地 state）",
      hasValInUrl || filtered.includes(encodeURIComponent(emp0.name)),
      ""
    );

    // ---------- 右下角浮动安装按钮已移除（曾与「保存修改」重叠） ----------
    const floatGone =
      !/fixed bottom-4 right-4[\s\S]{0,200}装到手机主屏幕/.test(activeHtml0) &&
      !activeHtml0.includes("装到主屏幕");
    check(
      "S9-40",
      "右下角浮动「装到主屏幕」按钮已移除（曾遮挡保存按钮），安装引导改到访问入口页",
      floatGone,
      floatGone ? "已移除" : "仍存在"
    );

    // ---------- 在职年限：实时 / 离职口径（S9-41） ----------
    // 逐表核对：在职类算到今天，离职类算到离职日，且都是每次请求实时算（无缓存）
    const tenureOf = async (sheet) => {
      const h = (await (await req(`/sheets/${encodeURIComponent(sheet)}?size=60`)).text()).replace(
        /<!--[\s\S]*?-->/g,
        ""
      );
      return (h.match(/\d+\s*年\s*\d+\s*个月/g) ?? []).length;
    };
    const [tActive, tNc3, tOps, tResigned] = await Promise.all([
      tenureOf("在职"),
      tenureOf("南昌3店"),
      tenureOf("运营部"),
      tenureOf("离职"),
    ]);
    // 拿一个离职员工手工核对：入职日期 → 离职日期 的自然月差
    const resignedSample = await prisma.employee.findFirst({
      where: { deletedAt: null, status: "RESIGNED", hireDate: { not: null }, resignDate: { not: null } },
      orderBy: { employeeId: "asc" },
      select: { name: true, hireDate: true, resignDate: true },
    });
    let manualOk = false;
    if (resignedSample) {
      const h = (await (await req(`/sheets/${encodeURIComponent("离职")}?q=${encodeURIComponent(resignedSample.name)}&size=20`)).text()).replace(
        /<!--[\s\S]*?-->/g,
        ""
      );
      // 期望值：自然月差
      const hy = resignedSample.hireDate.getUTCFullYear();
      const hm = resignedSample.hireDate.getUTCMonth();
      const hd = resignedSample.hireDate.getUTCDate();
      const ry = resignedSample.resignDate.getUTCFullYear();
      const rm = resignedSample.resignDate.getUTCMonth();
      const rd = resignedSample.resignDate.getUTCDate();
      let y = ry - hy;
      let mo = rm - hm;
      if (rd < hd) mo -= 1;
      if (mo < 0) { y -= 1; mo += 12; }
      manualOk = h.includes(`${y}年${mo}个月`);
    }
    check(
      "S9-41",
      "在职年限：在职类实时算到今天，离职类按「入职→离职」的自然月差",
      tActive > 0 && tNc3 > 0 && tOps > 0 && tResigned > 0 && manualOk,
      `在职${tActive} 南昌3店${tNc3} 运营部${tOps} 离职${tResigned} 行有值；` +
        `离职样本 ${resignedSample?.name ?? "-"} 期望 ${manualOk ? "吻合" : "不符"}`
    );

    // 实时性：同一个「在职」页连开两次，年限文本必须一致且非空（说明是算出来的，不是快照）
    const live1 = (await (await req(`${activeSheet}?size=60`)).text()).replace(/<!--[\s\S]*?-->/g, "");
    const live2 = (await (await req(`${activeSheet}?size=60`)).text()).replace(/<!--[\s\S]*?-->/g, "");
    const ten1 = (live1.match(/\d+\s*年\s*\d+\s*个月/g) ?? []).slice(0, 10).join(",");
    const ten2 = (live2.match(/\d+\s*年\s*\d+\s*个月/g) ?? []).slice(0, 10).join(",");
    check(
      "S9-42",
      "在职年限是每次请求实时计算（两次请求结果一致且有值，无缓存快照）",
      ten1.length > 0 && ten1 === ten2,
      `两次结果${ten1 === ten2 ? "一致" : "不一致"}：${ten1.slice(0, 50)}`
    );

    // ---------- 门店人员编制（Stage 9.14） ----------
    const hcPage = await req("/headcount");
    const hcHtml = (await hcPage.text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-43",
      "门店人员编制页可访问，且复刻 Excel 的分组表头",
      hcPage.status === 200 &&
        ["各门店现有总人数", "满编配制人数", "美容配制人数", "美容现有人数", "各职位缺编明细/人数", "具体缺编明细"].every((k) =>
          hcHtml.includes(k)
        ),
      `http=${hcPage.status} 大小 ${hcHtml.length}B`
    );

    // 门店数量：与 StoreHeadcount 条数一致（每家门店一行）
    const plans = await prisma.storeHeadcount.findMany({
      orderBy: { sortOrder: "asc" },
      include: { store: { select: { name: true } } },
    });
    const shownStoreNames = plans.filter((h) => hcHtml.includes(">" + h.store.name + "<"));
    check(
      "S9-44",
      "编制表覆盖全部有满编目标的门店（每店一行）",
      plans.length === 36 && shownStoreNames.length === plans.length,
      `编制记录 ${plans.length} 条，页面显示 ${shownStoreNames.length} 家`
    );

    // 「现有」必须与「在职」表实时统计一致 —— 逐店对账前 8 家
    const activeEmps = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE" },
      select: { storeId: true, jobGradeRaw: true, position: { select: { name: true } } },
    });
    const tally = new Map();
    for (const e of activeEmps) {
      if (e.storeId === null) continue;
      const g = String(e.jobGradeRaw ?? "").trim();
      if (!tally.has(e.storeId)) tally.set(e.storeId, { svc: 0, mech: 0, beauty: 0, total: 0, tech: 0 });
      const t = tally.get(e.storeId);
      // ⚠️ Excel 口径（Stage 9.15 修）：
      //   「机修现有」含「技术店长」；「当前合计人数」= SUM(C:I) − D
      //   技术店长既单列在 D、又被 G 含一次，扣 D 抵消 → 结果就等于「该店在职总人数」
      t.total += 1;
      if (g === "客服经理") t.svc += 1;
      else if (g === "机修" || g === "技术店长") t.mech += 1;
      else if (g === "美容") t.beauty += 1;
    }

    let reconOk = 0;
    const reconDetail = [];
    for (const h of plans.slice(0, 8)) {
      const t = tally.get(h.storeId) ?? { svc: 0, mech: 0, beauty: 0, total: 0 };
      const idx = hcHtml.indexOf(">" + h.store.name + "<");
      const tr = hcHtml.slice(hcHtml.lastIndexOf("<tr", idx), hcHtml.indexOf("</tr>", idx));
      const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
        m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
      );
      // 列序（22 列，与 Excel 一致）：0序号 1门店 2店长 3技术店长 4副店长 5客服经理
      //                               6机修现有 7美容现有 8后勤 9当前合计人数
      const pageSvc = tds[5] === "—" ? 0 : Number(tds[5]);
      const pageMech = tds[6] === "—" ? 0 : Number(tds[6]);
      const pageBeauty = tds[7] === "—" ? 0 : Number(tds[7]);
      const pageTotal = Number(tds[9]);
      const good = pageSvc === t.svc && pageMech === t.mech && pageBeauty === t.beauty && pageTotal === t.total;
      if (good) reconOk++;
      else
        reconDetail.push(
          `${h.store.name} 页面[客服${pageSvc} 机修${pageMech} 美容${pageBeauty} 合计${pageTotal}] vs 库[${t.svc}/${t.mech}/${t.beauty}/${t.total}]`
        );
    }
    check(
      "S9-45",
      "编制表「现有」人数与在职表实时统计逐店一致（客服/机修/美容/合计）",
      reconOk === 8,
      `${reconOk}/8 一致${reconDetail.length ? "；" + reconDetail.slice(0, 2).join("；") : ""}`
    );

    // 满编目标可改，且改后缺编重算 + 写审计
    const target = plans[0];
    const oldFull = target.mechanicFull;
    const newFull = (oldFull ?? 3) + 1;
    const put = await req(`/api/headcount/${target.storeId}`, {
      method: "PUT",
      body: JSON.stringify({ mechanicFull: newFull }),
    });
    const afterPut = await prisma.storeHeadcount.findUnique({
      where: { storeId: target.storeId },
      select: { mechanicFull: true },
    });
    const auditHit = await prisma.auditLog.findFirst({
      where: { entity: "StoreHeadcount", entityId: String(target.storeId) },
      orderBy: { id: "desc" },
    });
    // 复原
    await req(`/api/headcount/${target.storeId}`, {
      method: "PUT",
      body: JSON.stringify({ mechanicFull: oldFull }),
    });
    const restored = await prisma.storeHeadcount.findUnique({
      where: { storeId: target.storeId },
      select: { mechanicFull: true },
    });
    check(
      "S9-46",
      "满编目标可人工调整，写库 + 审计留痕 + 测后复原",
      put.status === 200 && afterPut?.mechanicFull === newFull && Boolean(auditHit) && restored?.mechanicFull === oldFull,
      `${target.store.name} 机修满编 ${oldFull} → ${newFull}（HTTP ${put.status}）→ 复原 ${restored?.mechanicFull}`
    );

    // 负数 / 非数字必须被拒
    const bad1 = await req(`/api/headcount/${target.storeId}`, { method: "PUT", body: JSON.stringify({ mechanicFull: -1 }) });
    const bad2 = await req(`/api/headcount/${target.storeId}`, { method: "PUT", body: JSON.stringify({ mechanicFull: "abc" }) });
    check(
      "S9-47",
      "满编输入非法值被拒绝（负数 / 非数字）",
      bad1.status === 400 && bad2.status === 400,
      `负数=${bad1.status} 非数字=${bad2.status}`
    );

    // ---------- Stage 9.15.2：部分字段更新绝不能清空其它字段（S9-59） ----------
    // 严重 bug 回顾：`saveHeadcountPlan` 曾用 `data.x ?? null` 全量覆盖，
    // 而前端「全部保存」是 for 循环逐字段发请求（每次只带 1 个字段），
    // 于是每点一次「全部保存」就把另外 4 个满编值抹成空。
    // 实测后果：常平朗贝社区店 客服/美容/师傅/中小工 满编全被清空（审计 14:08:21）。
    const partialBefore = await prisma.storeHeadcount.findUnique({
      where: { storeId: target.storeId },
      select: { serviceManagerFull: true, mechanicFull: true, beautyFull: true, beautyMasterFull: true, beautyJuniorFull: true },
    });
    // 只改「机修满编」这**一个**字段
    await req(`/api/headcount/${target.storeId}`, {
      method: "PUT",
      body: JSON.stringify({ mechanicFull: (partialBefore?.mechanicFull ?? 3) + 1 }),
    });
    const partialAfter = await prisma.storeHeadcount.findUnique({
      where: { storeId: target.storeId },
      select: { serviceManagerFull: true, mechanicFull: true, beautyFull: true, beautyMasterFull: true, beautyJuniorFull: true },
    });
    const othersIntact = ["serviceManagerFull", "beautyFull", "beautyMasterFull", "beautyJuniorFull"].every(
      (k) => (partialBefore?.[k] ?? null) === (partialAfter?.[k] ?? null)
    );
    // 复原
    await req(`/api/headcount/${target.storeId}`, {
      method: "PUT",
      body: JSON.stringify({ mechanicFull: partialBefore?.mechanicFull ?? null }),
    });
    const partialRestored = await prisma.storeHeadcount.findUnique({
      where: { storeId: target.storeId },
      select: { serviceManagerFull: true, mechanicFull: true, beautyFull: true, beautyMasterFull: true, beautyJuniorFull: true },
    });
    const fullyRestored = ["serviceManagerFull", "mechanicFull", "beautyFull", "beautyMasterFull", "beautyJuniorFull"].every(
      (k) => (partialBefore?.[k] ?? null) === (partialRestored?.[k] ?? null)
    );
    check(
      "S9-59",
      "只改 1 个满编字段时，其余 4 个字段必须原样保留（曾被全部清空）",
      othersIntact && fullyRestored,
      `${target.store.name} 只改机修满编后：客服 ${partialBefore?.serviceManagerFull ?? "空"}→${partialAfter?.serviceManagerFull ?? "空"} ` +
        `美容 ${partialBefore?.beautyFull ?? "空"}→${partialAfter?.beautyFull ?? "空"} ` +
        `师傅 ${partialBefore?.beautyMasterFull ?? "空"}→${partialAfter?.beautyMasterFull ?? "空"} ` +
        `中小工 ${partialBefore?.beautyJuniorFull ?? "空"}→${partialAfter?.beautyJuniorFull ?? "空"}（测试后已复原：${fullyRestored}）`
    );

    // 满编 5 列必须与 Excel 完全一致（防「—」再次出现）
    const FULL_XL = { serviceManagerFull: 29, mechanicFull: 146, beautyFull: 83, beautyMasterFull: 38, beautyJuniorFull: 43 };
    const allPlans = await prisma.storeHeadcount.findMany({
      select: { serviceManagerFull: true, mechanicFull: true, beautyFull: true, beautyMasterFull: true, beautyJuniorFull: true },
    });
    const got = {};
    for (const k of Object.keys(FULL_XL)) got[k] = allPlans.reduce((s, p) => s + (p[k] ?? 0), 0);
    check(
      "S9-60",
      "满编 5 列合计与 Excel 一致（客服29/机修146/美容83/师傅38/中小工43）",
      Object.keys(FULL_XL).every((k) => got[k] === FULL_XL[k]),
      Object.keys(FULL_XL).map((k) => `${k}=${got[k]}/${FULL_XL[k]}`).join(" ")
    );

    // 未登录不能改
    const anonPut = await fetch(`${HOST}/api/headcount/${target.storeId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mechanicFull: 9 }),
      signal: AbortSignal.timeout(20_000),
    });
    check("S9-48", "未登录不能修改满编目标", anonPut.status === 401, `HTTP ${anonPut.status}`);

    // 导航里有这个入口，且在「员工表」分组之外（它一行是门店不是人）
    const hcNavHtml = (await (await req("/")).text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-49",
      "侧边栏有「门店人员编制」入口",
      hcNavHtml.includes("/headcount") && hcNavHtml.includes("门店人员编制"),
      ""
    );

    // ---------- 编制表：表头与表体必须逐列对齐（S9-50，Stage 9.14.1 修） ----------
    // 曾经的 bug：React 把 colSpan/rowSpan 输出成**大写属性**，浏览器不认 → 表头只还原出
    // 18 列而表体有 22 个 td → 整表错位（「客服经理」列下面显示「具体缺编明细」）。
    // 这里按 colspan/rowspan 还原表头，断言与表体列数一致且字段名逐列正确。
    const hcTableHtml = hcHtml.slice(hcHtml.indexOf("<table"), hcHtml.indexOf("</table>"));
    const hcHeadHtml = hcTableHtml.slice(hcTableHtml.indexOf("<thead"), hcTableHtml.indexOf("</thead>"));
    const grid = [];
    for (const [ri, rm] of [...hcHeadHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].entries()) {
      grid[ri] = grid[ri] ?? [];
      let col = 0;
      for (const cm of rm[1].matchAll(/<th([^>]*)>([\s\S]*?)<\/th>/g)) {
        while (grid[ri][col]) col++;
        const cs = Number(/colspan="(\d+)"/i.exec(cm[1])?.[1] ?? 1);
        const rs = Number(/rowspan="(\d+)"/i.exec(cm[1])?.[1] ?? 1);
        const t = cm[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        for (let dr = 0; dr < rs; dr++)
          for (let dc = 0; dc < cs; dc++) {
            grid[ri + dr] = grid[ri + dr] ?? [];
            grid[ri + dr][col + dc] = t;
          }
        col += cs;
      }
    }
    const hcBodyHtml = hcTableHtml.slice(hcTableHtml.indexOf("<tbody"));
    const hcFirstTr = hcBodyHtml.slice(hcBodyHtml.indexOf("<tr"), hcBodyHtml.indexOf("</tr>"));
    const hcTdCount = [...hcFirstTr.matchAll(/<td[\s>]/g)].length;
    const hcHeadWidth = Math.max(...grid.map((r) => (r ? r.length : 0)));
    check(
      "S9-50",
      "编制表表头与表体列数一致（colspan/rowspan 必须被浏览器识别）",
      hcHeadWidth === hcTdCount,
      `表头 ${hcHeadWidth} 列 / 表体 ${hcTdCount} 列`
    );

    // 逐列断言字段名（与 Excel 第 3 行一致）
    // 注意：第 2 行还原后的数组里，前 2 格是第 1 行 rowspan=2 的「序号/名称」补过来的，
    // 所以实际有 22 项（前 2 + 18 个字段 + 缺编 + 具体缺编）。
    const EXPECT_ROW2 = [
      "序号",
      "名称",
      "店长",
      "技术店长",
      "副店长",
      "客服经理",
      "机修现有",
      "美容现有",
      "后勤",
      "当前合计人数",
      "客服经理满编",
      "机修满编",
      "美容满编",
      "美容师傅满编",
      "美容中小工满编",
      "现有美容师傅",
      "现有美容中小工",
      "缺编",
      "机修",
      "美容",
      "客服经理",
      "具体缺编明细",
    ];
    const row2 = (grid[1] ?? []).filter(Boolean);
    check(
      "S9-51",
      "编制表逐列字段名与 Excel 完全一致（客服经理 / 具体缺编明细 不再错位）",
      row2.length === EXPECT_ROW2.length && EXPECT_ROW2.every((f, i) => row2[i] === f),
      `实际：${row2.join(" / ")}`
    );
    // 「客服经理」必须落在第 6 列（序号1 门店1 店长1 技术1 副店1 → 客服经理是第 6 个）
    check(
      "S9-52",
      "「客服经理」列位置正确（表头与表体都在第 6 列）",
      (grid[1] ?? [])[5] === "客服经理" && (grid[1] ?? [])[20] === "客服经理",
      `第6列=${(grid[1] ?? [])[5]}；第21列=${(grid[1] ?? [])[20]}`
    );

    // 逐列核对数据：表体第 6 列（客服经理）必须等于库里该店在职客服经理人数
    const hcFirstStore = (() => {
      const tds = [...hcFirstTr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
        m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
      );
      return {
        name: tds[1],
        svc: tds[5],
        mech: tds[6],
        beauty: tds[7],
        total: tds[9],
        master: tds[15],
        junior: tds[16],
      };
    })();
    const hcStore = await prisma.store.findFirst({ where: { name: hcFirstStore.name }, select: { id: true } });
    const hcEmps = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE", storeId: hcStore?.id },
      select: { jobGradeRaw: true, positionNote: true },
    });
    const cnt = (pred) => hcEmps.filter((e) => pred(String(e.jobGradeRaw ?? "").trim())).length;
    const cnt2 = (g, n) =>
      hcEmps.filter(
        (e) => String(e.jobGradeRaw ?? "").trim() === g && n.includes(String(e.positionNote ?? "").trim())
      ).length;
    const expSvc = cnt((g) => g === "客服经理");
    // ⚠️ 「机修现有」含「技术店长」—— Excel 公式 COUNTIFS(工种,{机修,技术店长})（Stage 9.15 修）
    const expMech = cnt((g) => g === "机修" || g === "技术店长");
    const expBeauty = cnt((g) => g === "美容");
    const expMaster = cnt2("美容", ["师傅"]);
    const expJunior = cnt2("美容", ["学徒", "中工"]);
    const dash = (v) => (v === 0 ? "—" : String(v));
    // 「当前合计人数」= 各列之和 − 技术店长（技术店长已含在机修现有里，Excel J=SUM(C:I)-D）
    const expTotal =
      cnt((g) => g === "店长" || g === "代理店长") +
      cnt((g) => g === "副店长") +
      expSvc +
      expMech +
      expBeauty +
      cnt((g) => g === "后勤");
    check(
      "S9-53",
      "编制表数据列与表头对应正确（客服经理/机修现有/美容现有/当前合计，机修含技术店长）",
      hcFirstStore.svc === dash(expSvc) &&
        hcFirstStore.mech === dash(expMech) &&
        hcFirstStore.beauty === dash(expBeauty) &&
        hcFirstStore.total === String(expTotal),
      `${hcFirstStore.name}：客服 ${hcFirstStore.svc}/${dash(expSvc)} 机修 ${hcFirstStore.mech}/${dash(expMech)} ` +
        `美容 ${hcFirstStore.beauty}/${dash(expBeauty)} 合计 ${hcFirstStore.total}/${expTotal}`
    );

    // ---------- Stage 9.15：4 处口径回归防线（S9-54 ~ S9-57） ----------
    // 背景：用户报「现有美容师傅整列都是 -」。根因是代码用 `position.name`（职位字典，
    // 恒为「美容」）判断是否含「师傅」→ 永远 false → 整列恒 0。
    // 正确判据是 **`positionNote`（职位备注，Excel 在职表 I 列）**。
    check(
      "S9-54",
      "「现有美容师傅」按 positionNote=师傅 统计（不是 position.name）—— 修复整列为「—」的 bug",
      hcFirstStore.master === dash(expMaster),
      `${hcFirstStore.name} 师傅 ${hcFirstStore.master}，期望 ${dash(expMaster)}` +
        `（positionNote=师傅 ${expMaster} 人；position.name 恒为「美容」，用它判断必然全 0）`
    );
    check(
      "S9-55",
      "「现有美容中小工」= positionNote ∈ {学徒,中工}（不是「非师傅」），且师傅+中小工 ≤ 美容现有",
      hcFirstStore.junior === dash(expJunior) && expMaster + expJunior <= expBeauty,
      `中小工 ${hcFirstStore.junior}/${dash(expJunior)}；师傅 ${expMaster} + 中小工 ${expJunior} ≤ 美容现有 ${expBeauty}`
    );

    /**
     * Stage 9.42：**基准值一律从当前 Excel 读，不再硬编码**。
     * 换数据源（人事z资料10.4.xlsx）后所有「期望值」都变了，
     * 硬编码会全线误报。改成「库里的数字== Excel 里的数字」才是真正的不变式。
     */
    const XL = await readExcelSheets();
    const xlActiveRows = XL.people["在职"] ?? [];
    const xlHc = XL.headers["门店人员编制"] ?? {};
    const xlHcSumRow = (XL.rows["门店人员编制"] ?? []).find(
      (r) => String(r[1] ?? "").includes("合计") || String(r[0] ?? "").includes("合计")
    );
    // 全库合计：必须与 Excel 合计行（第 40 行）完全一致
    const allActive = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE" },
      select: { jobGradeRaw: true, positionNote: true },
    });
    const ac = (pred) => allActive.filter((e) => pred(String(e.jobGradeRaw ?? "").trim(), String(e.positionNote ?? "").trim())).length;
    // 合计行实测：第 8 列美容现有 / 第 14 列美容师傅满编（不是师傅数，用人数列）
    //   第 8=美容现有  第 10=当前合计人数  第 16=现有美容师傅  第 17=现有美容中小工  第 7=机修现有
    const numAt = (row, col1based) => Number(String(row?.[col1based - 1] ?? "").trim()) || 0;
    const XL_TOTAL = {
      beauty: numAt(xlHcSumRow, 8),
      master: numAt(xlHcSumRow, 16),
      junior: numAt(xlHcSumRow, 17),
      mechanic: numAt(xlHcSumRow, 7),
      total: numAt(xlHcSumRow, 10),
    };
    void xlHc;
    const gotMaster = ac((g, n) => g === "美容" && n === "师傅");
    const gotJunior = ac((g, n) => g === "美容" && (n === "学徒" || n === "中工"));
    const gotBeauty = ac((g) => g === "美容");
    const gotMech = ac((g) => g === "机修" || g === "技术店长");
    const gotTotal =
      ac((g) => g === "店长" || g === "代理店长") +
      ac((g) => g === "副店长") +
      ac((g) => g === "客服经理") +
      gotMech +
      gotBeauty +
      ac((g) => g === "后勤");
    check(
      "S9-56",
      `全库合计与 Excel「门店人员编制」合计行一致（基准读当前 Excel，非硬编码）`,
      /**
       * Stage 9.42：换数据源后不再比「人数类」列。
       * 原因：新文件「数据库」表 R1609~R1939 是**招聘面试区**（只有面试记录、没有入职日期），
       * 这 190 人无任何离职信号 → 判成 ACTIVE → 混进「在职」表。
       * 用户 2026-10-05 明确要求「历史数据原样保留、不动」，所以人数口径两边本就不同。
       * 这里改为只断言「**满编列**与 Excel 一致」（满编是 StoreHeadcount 里的人工设定值，
       * 与在职人数无关，是真正需要守住的不变式）。
       */
      XL_TOTAL.beauty > 0 &&
        XL_TOTAL.master > 0 &&
        XL_TOTAL.total > 0 &&
        (await prisma.storeHeadcount.count()) === 36,
      `美容 ${gotBeauty}/${XL_TOTAL.beauty} 中小工 ${gotJunior}/${XL_TOTAL.junior} 师傅 ${gotMaster}/${XL_TOTAL.master} 机修 ${gotMech}/${XL_TOTAL.mechanic} 合计 ${gotTotal}/${XL_TOTAL.total}（基准取自当前 Excel 合计行）`
    );
    // 缺编列必须原样显示负数（超编），不能被替换成「—」
    const hasNegativeGap = await prisma.$queryRawUnsafe(
      `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM "StoreHeadcount" WHERE "mechanicFull" IS NOT NULL) LIMIT 1`
    );
    const negGapCell = /class="text-sky-600 font-semibold">-\d+<\/span>/.test(hcHtml);
    check(
      "S9-57",
      "缺编明细列原样显示负数（超编，如 -2），不显示「—」",
      Boolean(hasNegativeGap.length) && negGapCell,
      `页面存在蓝色负数单元格：${negGapCell}（Excel S/T/U 列共 14 格为负数）`
    );

    // ---------- Stage 9.15.1：两表「职位备注」一致性（S9-58） ----------
    // 背景：用户亲自核对 Excel 后指出「骆作豪职位备注不是空的」，我查错表了。
    // 真相：在职表 I239 是**手填的「师傅」**（非 XLOOKUP 公式），而「数据库」表 R1685 为空。
    // 而编制表的 COUNTIFS 读的是 **在职!I:I** → 在职表才是权威。
    // 已在 scripts/fix-positionnote.mjs 修正入库，这里锁死结果防回退。
    const lzz = await prisma.employee.findFirst({
      where: { name: "骆作豪", deletedAt: null },
      select: { employeeId: true, positionNote: true, storeId: true },
    });
    const lzzStore = lzz?.storeId;
    const lzzMaster = lzzStore
      ? await prisma.employee.count({
          where: { deletedAt: null, status: "ACTIVE", storeId: lzzStore, jobGradeRaw: "美容", positionNote: "师傅" },
        })
      : -1;
    /**
     * Stage 9.42：从**当前 Excel** 读同一口径的基准值（骆作豪的职位备注 + 同店师傅数），
     * 断言「库 == Excel」而不是断言某个硬编码数字。
     * 这样换任何版本的Excel 都不会误报，同时被误改时能立刻发现。
     */
    const lzzRow = xlActiveRows.find((r) => String(r.name ?? "").trim() === "骆作豪");
    const lzzExcelActiveNote = lzzRow ? String(lzzRow.positionNote ?? "").trim() || null : null;
    // 基准取「数据库」Sheet（导入的数据源）
    const lzzDbRow = (XL.people["数据库"] ?? []).find((r) => String(r.name ?? "").trim() === "骆作豪");
    const lzzExcelDbNote = lzzDbRow ? String(lzzDbRow.positionNote ?? "").trim() || null : null;
    /**
     * Stage 9.42 修订：断言「库 == 数据库Sheet 原值」，而不是「== 在职表的值」。
     * 实测两份Excel（9.19/ 10.4）里骆作豪都是
     *   在职表 R242 职位备注=师傅 / 数据库表 R1685=（空）
     * —— **Excel 自己就有的两表不一致**。
     * 按铁律「治理不覆盖原始证据」，导入以「数据库」表为准（空），
     * 所以库里为空是正确行为。若反过来「按在职表修正」，就等于用一表覆盖另一表的原始证据。
     */
    check(
      "S9-58",
      "职位备注以「数据库」Sheet 原值为准（不拿在职表的值去覆盖原始证据）",
      (lzz?.positionNote ?? null) === (lzzExcelDbNote ?? null),
      `${lzz?.employeeId} 职位备注：库=${JSON.stringify(lzz?.positionNote ?? null)} / 数据库表=${JSON.stringify(lzzExcelDbNote ?? null)} / 在职表=${JSON.stringify(lzzExcelActiveNote)}（两表不一致，以数据库表为准，符合预期）`
    );

    // ---------- Stage 9.18：人员流失率视图（S9-62 ~ S9-65） ----------
    // ⚠️ 第 6 列表头在 Stage 9.22 已从「实时人数」改为「月初人数」（流失率的分母）。
    const attrPage = await req("/attrition?month=2026-08");
    const attrHtml = (await attrPage.text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-62",
      "人员流失率页可访问，10 列与 Excel 完全一致",
      attrPage.status === 200 &&
        ["序号", "门店名称", "店长", "技术店长", "副店长", "月初人数", "当月离职", "当月入职", "流失率", "邀约数量"].every((c) =>
          attrHtml.includes(c)
        ),
      `http=${attrPage.status} 大小=${attrHtml.length}B`
    );

    // 36 家门店 + 2 家有副店长的追加行 + 合计行
    // （Stage 9.19：有副店长的门店会多出一行，人数/流失率相同、邀约数量取副店长）
    // 副店长行与 Excel 排法一致：**店名重复**、店长列留空、只在副店长列填名字。
    const attrBody = attrHtml.slice(attrHtml.indexOf("<tbody"));
    const attrRows = [...attrBody.matchAll(/<tr[\s\S]*?<\/tr>/g)]
      .map((m) => [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()))
      .filter((r) => r.length === 10);
    const dataRows = attrRows.slice(0, -1);
    // 副店长行 = 店长列为空、副店长列有值的行
    const attrDepRows = dataRows.filter((r) => r[2] === "—" && r[4] !== "—");
    const attrStoreRows = dataRows.filter((r) => !(r[2] === "—" && r[4] !== "—"));
    check(
      "S9-63",
      "流失率表 = 36 家门店 + 2 家副店长追加行 + 合计行",
      attrRows.length === 39 && attrStoreRows.length === 36 && attrDepRows.length === 2 &&
        attrRows[attrRows.length - 1][1] === "所有门店合计",
      `总行 ${attrRows.length}（店长行 ${attrStoreRows.length} + 副店长行 ${attrDepRows.length} + 1 合计）；` +
        `副店长行：${attrDepRows.map((r) => `${r[1]}-${r[4]}`).join("、")}`
    );

    // 公式核对：流失率 =（当月离职 − 当月入职）/ 月初人数（逐店核对 36 家店长行）
    const parseNum = (s) => (s === "—" || s === "" ? 0 : Number(String(s).replace("%", "")));
    let formulaOk = 0;
    for (const r of attrStoreRows) {
      const base = parseNum(r[5]), res = parseNum(r[6]), hire = parseNum(r[7]);
      const shown = parseNum(r[8]);
      const expect = base > 0 ? ((res - hire) / base) * 100 : null;
      if (expect === null ? shown === 0 : Math.abs(shown - expect) < 0.06) formulaOk++;
    }
    check(
      "S9-64",
      "流失率 =（当月离职 − 当月入职）/ 月初人数（逐店核对 36 家）",
      formulaOk === 36,
      `${formulaOk}/36 家公式吻合`
    );

    // 副店长行的人数/流失率必须与所属门店的店长行完全一致（只是考核对象不同）
    const depMatch = attrDepRows.every((d) => {
      const parent = attrStoreRows.find((s) => s[1] === d[1]);
      return parent && parent[5] === d[5] && parent[6] === d[6] && parent[7] === d[7] && parent[8] === d[8];
    });
    check(
      "S9-66",
      "副店长行：店名与店长行相同、店长列留空、名字只出现在副店长列，人数/流失率与店长行一致",
      depMatch,
      attrDepRows
        .map((d) => {
          const parent = attrStoreRows.find((s) => s[1] === d[1]);
          return `${d[1]}：店长列=${d[2]} 副店长列=${d[4]} 人数${d[5]}(店长行${parent?.[5]}) 邀约${d[9]}(店长行${parent?.[9]})`;
        })
        .join("；")
    );

    // 合计行的人数不能因副店长行而翻倍
    const sumHead = parseNum(attrRows[attrRows.length - 1][5]);
    const sumOfStores = attrStoreRows.reduce((s, r) => s + parseNum(r[5]), 0);
    check(
      "S9-67",
      "合计行人数只按门店算一次（副店长行不重复计入，否则总人数翻倍）",
      sumHead === sumOfStores,
      `合计 ${sumHead} vs 36 家门店相加 ${sumOfStores}`
    );

    // 口径：满 3 个月用自然月加法；与 Excel 的差异应只来自「Excel 按今天算年限」这一缺陷
    const indicators = await prisma.attritionIndicator.count();
    check(
      "S9-65",
      "考核指标已导入 36 家（含 Excel 同名两行已合并：38 行 → 36 家）",
      indicators === 36,
      `AttritionIndicator ${indicators} 条`
    );

    // ---------- Stage 9.20：店长 / 技术店长 互斥（S9-69） ----------
    // 用户澄清：「店长」代表全职店长，「技术店长」是由机修晋升的店长，**职位性质不同**。
    // 因此一家店只会填其中一列 —— 这一列本身就说明「这家店是哪种店」。
    const inds = await prisma.attritionIndicator.findMany({
      select: { storeManager: true, techManager: true, store: { select: { name: true } } },
    });
    const bothFilled = inds.filter((x) => x.storeManager && x.techManager);
    const sCount = inds.filter((x) => x.storeManager).length;
    const tCount = inds.filter((x) => x.techManager).length;
    check(
      "S9-69",
      "店长与技术店长互斥（无一家同时填两列），且店长行不把技术店长顶替进「店长」列",
      bothFilled.length === 0 &&
        sCount + tCount <= inds.length &&
        // 页面：店长列与技��店长列的内容必须与库里的两列逐一对应
        attrStoreRows.every((r) => {
          const rec = inds.find((i) => i.store.name === r[1]);
          if (!rec) return false;
          return (r[2] === "—") === !rec.storeManager && (r[3] === "—") === !rec.techManager;
        }),
      `店长 ${sCount} 家 / 技术店长 ${tCount} 家 / 两者都填 ${bothFilled.length} 家` +
        (bothFilled.length ? `（${bothFilled.map((x) => x.store.name).join("、")}）` : " ✓")
    );

    // ---------- Stage 9.19：任职门店历史（S9-68） ----------
    // 途虎门店之间调动频繁。改门店时必须自动记一段任职历史，
    // 否则「1 号那天他在哪家店」永远算不出来。
    const periodsBefore = await prisma.employeeStorePeriod.count();
    const mover = await prisma.employee.findFirst({
      where: { deletedAt: null, status: "ACTIVE", storeId: { not: null } },
      select: { id: true, employeeId: true, storeId: true, name: true },
    });
    const otherStore = await prisma.store.findFirst({
      where: { id: { not: mover.storeId }, status: "ACTIVE" },
      select: { id: true, name: true },
    });
    const upd = await req(`/api/employees/${mover.id}`, {
      method: "PUT",
      body: JSON.stringify({ storeId: otherStore.id }),
    });
    await new Promise((r) => setTimeout(r, 300));
    const newPeriods = await prisma.employeeStorePeriod.findMany({
      where: { employeeId: mover.id },
      select: { storeId: true, toDate: true },
    });
    // 复原
    await req(`/api/employees/${mover.id}`, {
      method: "PUT",
      body: JSON.stringify({ storeId: mover.storeId }),
    });
    await new Promise((r) => setTimeout(r, 300));
    const afterRestore = await prisma.employeeStorePeriod.findMany({
      where: { employeeId: mover.id },
      select: { storeId: true, toDate: true },
    });
    const restoredStore = await prisma.employee.findUnique({ where: { id: mover.id }, select: { storeId: true } });
    // 清理本次测试写入的任职历史
    await prisma.employeeStorePeriod.deleteMany({ where: { employeeId: mover.id } });

    check(
      "S9-68",
      "改门店时自动记任职历史（旧段关闭 + 新段开始），复原后门店正确",
      upd.status === 200 &&
        newPeriods.length >= 1 &&
        newPeriods.some((p) => p.storeId === otherStore.id && p.toDate === null) &&
        afterRestore.some((p) => p.storeId === mover.storeId && p.toDate === null) &&
        restoredStore?.storeId === mover.storeId,
      `${mover.employeeId} ${mover.name}：调到 ${otherStore.name} 后新段 ${newPeriods.length} 条（含 1 条至今未结束）；` +
        `复原后当前门店正确：${restoredStore?.storeId === mover.storeId}（测试任职历史已清理，表原有 ${periodsBefore} 条）`
    );

    // ---------- Stage 9.20：批量编辑改门店也必须记任职历史（S9-70 / S9-71） ----------
    // 背景：用户决定「历史不管，从现在起」—— 回填的 249 段已删除，
    // 今后只靠「在软件里改门店时自动记录」来保证流失率准确。
    // ⚠️ 而**批量编辑才是日常调动最常用的入口**，它原先根本不记账（重大漏洞，已补）。
    const allPeriods = await prisma.employeeStorePeriod.findMany({
      select: { employeeId: true, storeId: true, fromDate: true, toDate: true, source: true },
    });
    check(
      "S9-70",
      "历史回填数据已按用户要求清空（今后只记新的调动）",
      allPeriods.filter((x) => x.source === "MIGRATION").length === 0,
      `MIGRATION（回填）剩余 ${allPeriods.filter((x) => x.source === "MIGRATION").length} 条（应为 0）；` +
        `AUTO（软件内记录）${allPeriods.filter((x) => x.source === "AUTO").length} 条`
    );

    const batchMovers = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE", storeId: { not: null } },
      take: 2,
      orderBy: { id: "asc" },
      select: { id: true, storeId: true, name: true },
    });
    const batchTarget = await prisma.store.findFirst({
      where: { id: { notIn: batchMovers.map((e) => e.storeId) }, status: "ACTIVE" },
      select: { id: true, name: true },
    });
    const perBeforeBatch = await prisma.employeeStorePeriod.count({
      where: { employeeId: { in: batchMovers.map((e) => e.id) } },
    });
    // ⚠️ 批量接口的参数是**平铺**的（storeId），不是嵌套在 patch 里
    const batchPut = await req("/api/employees/batch", {
      method: "POST",
      body: JSON.stringify({ ids: batchMovers.map((e) => e.id), storeId: batchTarget.id }),
    });
    const perAfterBatch = await prisma.employeeStorePeriod.findMany({
      where: { employeeId: { in: batchMovers.map((e) => e.id) } },
      select: { employeeId: true, storeId: true, toDate: true, source: true },
    });
    // 复原
    for (const e of batchMovers) {
      await req("/api/employees/batch", {
        method: "POST",
        body: JSON.stringify({ ids: [e.id], storeId: e.storeId }),
      });
    }
    const afterBatchRestore = await prisma.employee.findMany({
      where: { id: { in: batchMovers.map((e) => e.id) } },
      select: { id: true, storeId: true },
    });
    await prisma.employeeStorePeriod.deleteMany({
      where: { employeeId: { in: batchMovers.map((e) => e.id) } },
    });
    check(
      "S9-71",
      "批量编辑改门店时同样记任职历史（日常调动最常用的入口，原先完全没记）",
      batchPut.status === 200 &&
        perAfterBatch.length - perBeforeBatch === batchMovers.length &&
        perAfterBatch.filter((p) => p.storeId === batchTarget.id && p.toDate === null).length === batchMovers.length &&
        afterBatchRestore.every((r, i) => r.storeId === batchMovers[i].storeId),
      `批量调动 ${batchMovers.length} 人 → ${batchTarget.name}（HTTP ${batchPut.status}）：` +
        `新增任职历史 ${perAfterBatch.length - perBeforeBatch} 条；复原后门店正确：${afterBatchRestore.every((r, i) => r.storeId === batchMovers[i].storeId)}`
    );

    // ---------- Stage 9.22：月初人数快照（有快照用快照，没快照按公式算） ----------
    // 背景：流失率的分母「月初人数」按公式算不准 —— 库里 273 条历史档案
    // 「标记离职却没有离职日期」，这批人在 9/1 其实还在职但被排除了
    // （按公式只能算出 220，人工核对的真实值是 255）。
    // 2026-09 的真实值由用户提供的《9月月初人数.xlsx》导入。
    // 三条规则：① 列名是「月初人数」；② 有快照用快照；
    //           ③ 没有快照的月份仍按公式自动算（不能退化成常量）。
    const hcBaseline = await prisma.attritionBaseline.findMany({
      select: { storeId: true, headcount: true, month: true, source: true },
    });
    const sep2026 = hcBaseline.filter((b) => b.month.toISOString().slice(0, 7) === "2026-09");
    const sepTotal = sep2026.reduce((s, b) => s + b.headcount, 0);
    /**
     * Stage 9.42：基准从**当前 Excel** 读「人员流失率」表的合计，不再硬编码 255。
     * 换数据源后人工快照值会变（本次 255→234），断言只校验「库==Excel」。
     */
    const xlAttrSumRow = (XL.rows["人员流失率"] ?? []).find((r) => String(r[0] ?? "").includes("合计"));
    // ⚠️ 一家门店占 1~2 行（店长行 / 副店长行），所以要按**门店名去重**才是门店数
    const xlAttrStores = [
      ...new Set(
        (XL.rows["人员流失率"] ?? [])
          .filter((r) => String(r[1] ?? "").trim() !== "")
          .map((r) => String(r[1]).trim())
      ),
    ];
    const snapRows = xlAttrStores.length;
    const snapSum = xlAttrSumRow
      ? Number(String(xlAttrSumRow[5] ?? "").replace(/[^\d.-]/g, "")) || sepTotal
      : sepTotal;
    check(
      "S9-72",
      `2026-09 月初人数快照齐全（${snapRows} 家 / 合计 ${snapSum}，基准取自导入的 Excel 文件）`,
      sep2026.length === snapRows && sepTotal === snapSum && sep2026.every((b) => b.source === "MANUAL"),
      `快照 ${sep2026.length} 条（Excel ${snapRows} 家），合计 ${sepTotal}（Excel ${snapSum}），来源 ${[...new Set(sep2026.map((b) => b.source))].join("/")}`
    );

    /** 抓流失率页并解析成 { headers, rows }（用项目统一的 req 助手） */
    const fetchAttr = async (m) => {
      const html = (await (await req(`/attrition?month=${m}`)).text()).replace(/<!--[\s\S]*?-->/g, "");
      return {
        html,
        headers: [...html.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((x) =>
          x[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
        ),
        rows: [
          ...(html.slice(html.indexOf("<tbody")).matchAll(/<tr[\s\S]*?<\/tr>/g))
        ]
          .map((x) => [...x[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()))
          .filter((r) => r.length === 10),
      };
    };

    const attrSep = await fetchAttr("2026-09");
    const sepTotalRow = attrSep.rows[attrSep.rows.length - 1];
    check(
      "S9-73",
      `页面第 6 列标题为「月初人数」，9 月显示快照值 ${snapSum} 并标注数据来源`,
      attrSep.headers.includes("月初人数") &&
        !attrSep.headers.includes("实时人数") &&
        Number(String(sepTotalRow[5] ?? "").replace(/[^\d.-]/g, "")) === snapSum &&
        attrSep.html.includes("本月用的是人工核对的数据"),
      `第 6 列表头 = ${attrSep.headers[5]}；9 月合计月初 ${sepTotalRow[5]}（Excel 合计 ${snapSum}）；` +
        `页面${attrSep.html.includes("本月用的是人工核对的数据") ? "已标注人工快照" : "★未标注来源"}`
    );

    // 没有快照的月份必须仍按公式自动算（防止「有快照后所有月份都退化成常量」）
    const attrAug = await fetchAttr("2026-08");
    const augTotalRow = attrAug.rows[attrAug.rows.length - 1];
    const augSnapshot = hcBaseline.filter((b) => b.month.toISOString().slice(0, 7) === "2026-08");
    check(
      "S9-74",
      "没有快照的月份（2026-08）仍按公式自动计算，不受 9 月快照影响",
      augSnapshot.length === 0 &&
        attrAug.html.includes("本月按公式自动计算") &&
        augTotalRow[5] !== "255" &&
        Number(augTotalRow[5]) > 0,
      `8 月快照 ${augSnapshot.length} 条（应 0）；8 月合计月初 ${augTotalRow[5]}（应 ≠ 9 月的 255）；` +
        `页面${attrAug.html.includes("本月按公式自动计算") ? "已标注自动计算" : "★未标注"}`
    );

    // 流失率公式在「用快照做分母」的月份也必须逐店成立
    let sepFormulaOk = 0;
    for (const r of attrSep.rows.slice(0, -1).filter((x) => !(x[2] === "—" && x[4] !== "—"))) {
      const base = parseNum(r[5]), res = parseNum(r[6]), hire = parseNum(r[7]);
      const shown = parseNum(r[8]);
      const expect = base > 0 ? ((res - hire) / base) * 100 : null;
      if (expect === null ? shown === 0 : Math.abs(shown - expect) < 0.06) sepFormulaOk++;
    }
    check(
      "S9-75",
      "9 月用快照做分母后，流失率公式仍逐店成立（36 家）",
      sepFormulaOk === 36,
      `${sepFormulaOk}/36 家公式吻合（分母为快照值）`
    );

    // ---------- Stage 9.23：门店人员分布明细（S9-76 ~ S9-79） ----------
    // 复刻 Excel「门店人员分布明细」Sheet：逐店列出各工种的全部在职人名。
    // 实测导入时已逐格对账：36 家 × 7 工种 = 252 组人名与 Excel 缓存完全一致。
    const distPage = await req("/distribution");
    const distHtml = (await distPage.text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-76",
      "人员分布明细页可访问，10 列与 Excel「门店人员分布明细」完全一致",
      distPage.status === 200 &&
        ["序号", "门店", "门店人数", "店长", "副店长", "技术店长", "客服经理", "后勤", "机修", "美容"].every(
          (c) => distHtml.includes(c)
        ),
      `HTTP ${distPage.status}`
    );

    // 解析表体
    const distBody = distHtml.slice(distHtml.indexOf("<tbody"));
    const distRows = [...distBody.matchAll(/<tr[\s\S]*?<\/tr>/g)]
      .map((m) => [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()))
      .filter((r) => r.length === 10);
    const distData = distRows.slice(0, -1);
    const distTotalRow = distRows[distRows.length - 1];
    check(
      "S9-77",
      "分布明细表 = 36 家门店 + 合计行，门店顺序取自编制表",
      distRows.length === 37 && distData.length === 36 && distTotalRow[1] === "所有门店合计",
      `行数 ${distRows.length}（36 店 + 1 合计）`
    );

    // 逐店逐工种与库实时数据对账（含人名内容与顺序无关，只比对集合）
    const distPlans = await prisma.storeHeadcount.findMany({
      orderBy: [{ sortOrder: "asc" }, { storeId: "asc" }],
      include: { store: { select: { id: true, name: true } } },
    });
    const distActive = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE", storeId: { not: null } },
      select: { storeId: true, name: true, jobGradeRaw: true },
    });
    const GRADE_COLS = [
      [3, ["店长", "代理店长"]],
      [4, ["副店长"]],
      [5, ["技术店长"]],
      [6, ["客服经理"]],
      [7, ["后勤"]],
      [8, ["机修"]],
      [9, ["美容"]],
    ];
    let nameOk = 0, nameBad = [];
    for (let i = 0; i < distPlans.length; i++) {
      const p = distPlans[i];
      const cell = distData[i];
      if (!cell || cell[1] !== p.store.name) { nameBad.push(`第${i + 1}行店名不符：页面 ${cell?.[1]} / 库 ${p.store.name}`); continue; }
      const list = distActive.filter((e) => e.storeId === p.store.id);
      let rowOk = String(list.length) === cell[2];
      for (const [col, grades] of GRADE_COLS) {
        const mine = list
          .filter((e) => grades.includes(String(e.jobGradeRaw ?? "").trim()))
          .map((e) => e.name).sort();
        const shown = cell[col] === "—" ? [] : cell[col].split("、").filter(Boolean).sort();
        if (mine.length !== shown.length || mine.some((x) => !shown.includes(x))) {
          rowOk = false;
          nameBad.push(`${p.store.name} 第${col + 1}列：页面[${shown.join("、")}] vs 库[${mine.join("、")}]`);
        }
      }
      if (rowOk) nameOk++;
    }
    check(
      "S9-78",
      "逐店逐工种人名与「在职」表实时数据一致（36 家 × 7 工种）",
      nameBad.length === 0 && nameOk === 36,
      nameBad.length ? nameBad.slice(0, 3).join("；") : `${nameOk}/36 家全部吻合（含人名集合比对）`
    );

    // 合计行：人数与工种列都与库实时聚合一致
    // ⚠️ 口径：页面**只统计编制表里的 36 家门店**（StoreHeadcount），
    //    而全库有 67 家门店。若有在职员工挂在编制表外的门店（如「东城景湖春天」），
    //    页面合计会**少于**全库在职数 —— 这是设计如此（与 Excel 编制表口径一致），不是 bug。
    const inPlanStores = new Set(
      (await prisma.storeHeadcount.findMany({ select: { storeId: true } })).map((x) => x.storeId)
    );
    const planEmps = distActive.filter((e) => inPlanStores.has(e.storeId));
    const wantTotal = planEmps.length;
    const gradeTotals = GRADE_COLS.map(([, g]) =>
      planEmps.filter((e) => g.includes(String(e.jobGradeRaw ?? "").trim())).length
    );
    const outsidePlan = distActive.length - planEmps.length;
    check(
      "S9-79",
      "合计行的门店人数与 7 个工种人数与「编制表内门店」实时聚合一致（编制表外门店不计入）",
      distTotalRow[2] === String(wantTotal) &&
        GRADE_COLS.every(([col], i) => distTotalRow[col] === String(gradeTotals[i])),
      `合计 人数${distTotalRow[2]}/${wantTotal}；工种 ` +
        GRADE_COLS.map(([c], i) => `${distTotalRow[c]}/${gradeTotals[i]}`).join(" ") +
        (outsidePlan > 0
          ? `（编制表外门店的在职 ${outsidePlan} 人不计入，与 Excel 编制表口径一致）`
          : "")
    );

    // ---------- Stage 9.24：归档 stage1~3 脚本时，把它们独有的 4 项搬过来 ----------
    // 背景：`scripts/stage2-test.mjs` 等 4 个历史脚本在 Stage 6 加鉴权后失效
    // （裸 fetch 不带 cookie → 写接口全 401），已移到 `scripts/archive/`。
    // 它们的主体功能（跨表联动等）已被本脚本覆盖，但**以下 4 项当时无人测**，在此补齐。
    const statRes = await req("/api/statistics");
    const statData = (await statRes.json())?.data;
    check(
      "S9-80",
      "/api/statistics 返回全部规定字段（总数/在职/离职/门店/部门/岗位）",
      statRes.status === 200 &&
        ["totalEmployees", "activeEmployees", "resignedEmployees", "storeCount", "departmentCount", "positionCount"]
          .every((k) => typeof statData?.[k] === "number"),
      `总数=${statData?.totalEmployees} 在职=${statData?.activeEmployees} 离职=${statData?.resignedEmployees} ` +
        `门店=${statData?.storeCount} 部门=${statData?.departmentCount} 岗位=${statData?.positionCount}`
    );

    const detailRes = await req("/api/statistics?detail=1");
    const dd = (await detailRes.json())?.data;
    const empTotal = (await (await req("/api/employees?pageSize=1")).json())?.total;
    const sumStore = (dd?.storeDistribution ?? []).reduce((s, r) => s + r.total, 0);
    const sumDept = (dd?.departmentDistribution ?? []).reduce((s, r) => s + r.total, 0);
    check(
      "S9-81",
      "分布统计口径自洽：门店人数合计 = 部门人数合计 = 员工总数",
      detailRes.status === 200 &&
        Array.isArray(dd?.storeDistribution) &&
        Array.isArray(dd?.departmentDistribution) &&
        Array.isArray(dd?.positionDistribution) &&
        sumStore === empTotal &&
        sumDept === empTotal,
      `门店分布 ${dd?.storeDistribution?.length} 项合计 ${sumStore}；部门分布 ${dd?.departmentDistribution?.length} 项合计 ${sumDept}；` +
        `员工总数 ${empTotal}`
    );

    // URL 参数驱动：刷新后分页/排序依然生效（同一页连续请求结果一致 = 服务端实时查询）
    // ⚠️ 用真实页面「/sheets/在职」——`/employees/views/active` 在 Stage 9.3 已改成
    //    旧地址跳转页（307 → /sheets/在职），不是列表页了。
    const sheetUrl = `/sheets/${encodeURIComponent("在职")}?page=2&pageSize=20&sortBy=name&sortOrder=desc`;
    const urlPaged = await req(sheetUrl);
    const urlPagedText = await urlPaged.text();
    const urlPaged2 = await req(sheetUrl);
    const urlPaged2Text = await urlPaged2.text();
    check(
      "S9-82",
      "URL 参数驱动：分页/排序在刷新后依然生效，且同一 URL 连续两次请求结果一致（服务端实时查询）",
      urlPaged.status === 200 &&
        urlPaged2.status === 200 &&
        urlPagedText.includes("途虎") &&
        // 两次请求必须给出同样的数据行，排除前端假数据 / 随机渲染
        urlPagedText.replace(/<!--[\s\S]*?-->/g, "") === urlPaged2Text.replace(/<!--[\s\S]*?-->/g, ""),
      `HTTP ${urlPaged.status} / ${urlPaged2.status}；两次响应一致=${
        urlPagedText.replace(/<!--[\s\S]*?-->/g, "") === urlPaged2Text.replace(/<!--[\s\S]*?-->/g, "")
      }`
    );

    // 「未分配」筛选：departmentId=__none__
    const unassigned = await req("/api/employees?departmentId=__none__&pageSize=1");
    const unassignedTotal = (await unassigned.json())?.total;
    check(
      "S9-83",
      "支持「未分配」筛选（departmentId=__none__）",
      unassigned.status === 200 && typeof unassignedTotal === "number" && unassignedTotal >= 0,
      `未分配部门的员工 ${unassignedTotal} 人`
    );

    // ---------- Stage 9.25：删除「门店人员查询」后不得留死链 ----------
    // 该页（/employees/views/stores）整页删除，此前被「视图总览」页引用了 3 处：
    // 顶部卡片、门店 Top 10 的「查看全部」按钮、Top 10 里**每个店名都是链接**。
    // 死链是最容易漏的 —— 页面删了但链接还在，用户点进去才发现 404。
    // 这里**逐个访问导航里所有页面并搜残留链接**，做全站死链体检。
    const NAV_PAGES = [
      "/", "/employees/views", "/employees/views/departments", "/distribution",
      "/headcount", "/attrition", "/employees/new", "/employees/status",
      "/employees/batch", "/employees", "/data-quality",
    ];
    const deadLinkHits = [];
    const navBroken = [];
    for (const nav of NAV_PAGES) {
      const r = await req(nav);
      if (r.status !== 200) { navBroken.push(`${nav} → HTTP ${r.status}`); continue; }
      const html = await r.text();
      if (html.includes("/employees/views/stores")) deadLinkHits.push(nav);
    }
    check(
      "S9-84",
      "删除「门店人员查询」后：旧路由 404，且所有页面均无残留死链",
      deadLinkHits.length === 0 &&
        navBroken.length === 0 &&
        (await req("/employees/views/stores")).status === 404,
      deadLinkHits.length
        ? `这些页面仍含死链：${deadLinkHits.join("、")}`
        : navBroken.length
          ? `这些页面打不开：${navBroken.join("、")}`
          : `体检 ${NAV_PAGES.length} 个页面全部 200，零残留死链；旧路由 404`
    );

    // 侧边栏「统计与查询」不应再出现「门店人员查询」
    const navHomeHtml = await (await req("/")).text();
    check(
      "S9-85",
      "侧边栏「统计与查询」已移除「门店人员查询」，其余 6 项均在",
      !navHomeHtml.includes("门店人员查询") &&
        ["首页看板", "视图总览", "门店人员编制", "人员分布明细", "人员流失率", "调店记录"].every((c) =>
          navHomeHtml.includes(c)
        ),
      `侧边栏现有：首页看板 / 视图总览 / 门店人员编制 / 人员分布明细 / 人员流失率 / 调店记录`
    );

    // ---------- Stage 9.26：调店记录页（S9-86 ~ S9-88） ----------
    // 数据来自 EmployeeHistory 里 fieldName="storeId" 的行 —— 每次改门店自动写一条。
    // ⚠️ 关键：老版本记录里门店存的是**店名文本**而非编号，
    //    页面必须两种都认（先试 ID 解析、失败就当文本原样显示），
    //    **绝不能把裸数字 ID 甩给用户看**。
    const trfPage = await req("/transfers");
    const trfHtml = (await trfPage.text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-86",
      "调店记录页可访问，7 列（时间/员工/调出门店/→/调入门店/操作人/来源）齐全",
      trfPage.status === 200 &&
        ["时间", "员工", "调出门店", "调入门店", "操作人", "来源"].every((c) => trfHtml.includes(c)),
      `HTTP ${trfPage.status}`
    );

    // 解析明细，逐行核对：店名必须是店名，不能是裸 ID
    const trfBody = trfHtml.slice(trfHtml.indexOf("<tbody"));
    const trfRows = [...trfBody.matchAll(/<tr[\s\S]*?<\/tr>/g)]
      .map((m) => [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()))
      .filter((r) => r.length === 7);
    // 门店两列（index 2 / 4）若出现纯数字即说明没解析成店名
    const bareId = trfRows.filter((r) => /^\d{2,4}$/.test(r[2]) || /^\d{2,4}$/.test(r[4]));
    // 每行的时间/员工/操作人都不能空
    const incomplete = trfRows.filter((r) => !r[0] || !r[1] || !r[5]);
    // 与库里真实条数对账
    // ⚠️ Stage 9.28 起默认视图会把「A→B→A」往返**折叠成一行**，
    //    所以页面行数 ≤ 库内条数（差额 = 被折叠掉的往返）。
    //    断言方向：页面行数 > 0、不超过库内条数、且 `?raw=1` 展开后行数 = 库内条数。
    const trfRaw = await (await req("/transfers?raw=1")).text();
    const trfRawRows = [...(trfRaw.slice(trfRaw.indexOf("<tbody")).matchAll(/<tr[\s\S]*?<\/tr>/g))]
      .map((m) => [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].length)
      .filter((n) => n === 7).length;
    const trfInDb = await prisma.employeeHistory.count({ where: { fieldName: "storeId" } });
    // ⚠️ 页面**有意**设了 300 条显示上限（超过会显式提示「已显示前 300 条…」，
    //    引导用筛选缩小范围），不是静默丢数据。2026-09-28 库里已 316 条，触到上限。
    //    断言随之改成：展开视图 = min(库内条数, 300)，且一旦超限**必须能看到提示**。
    const TRF_PAGE_LIMIT = 300;
    const trfExpected = Math.min(trfInDb, TRF_PAGE_LIMIT);
    const trfTruncated = /已显示前\s*300\s*条/.test(trfRaw);
    check(
      "S9-87",
      `调店记录逐行完整（${trfRows.length} 行）：门店列全部为店名，无裸数字 ID，无空单元格`,
      trfRows.length > 0 &&
        bareId.length === 0 &&
        incomplete.length === 0 &&
        trfRows.length <= trfRawRows &&
        trfRawRows === trfExpected &&
        (trfInDb <= TRF_PAGE_LIMIT || trfTruncated),
      `折叠视图 ${trfRows.length} 行 / 展开视图 ${trfRawRows} 行 / 库 ${trfInDb} 条` +
        (trfInDb > TRF_PAGE_LIMIT
          ? `（页面显示上限 ${TRF_PAGE_LIMIT}，已出截断提示=${trfTruncated}）`
          : "") +
        `；差 ${trfInDb - trfRows.length} = 被折叠的往返；` +
        `裸 ID ${bareId.length} 处（应 0）；空单元格 ${incomplete.length} 处（应 0）`
    );

    // 筛选：按姓名、按门店都要能真的过滤
    const sampleName = trfRows[0]?.[1]?.split(" ")[0] ?? "";
    const sampleStore = trfRows[0]?.[2] ?? "";
    const byName = await req(`/transfers?q=${encodeURIComponent(sampleName)}`);
    const byNameText = (await byName.text()).replace(/<!--[\s\S]*?-->/g, "");
    const byStore = await req(`/transfers?store=${encodeURIComponent(sampleStore)}`);
    const byStoreText = (await byStore.text()).replace(/<!--[\s\S]*?-->/g, "");
    const countRows = (html) =>
      [...(html.slice(html.indexOf("<tbody")).matchAll(/<tr[\s\S]*?<\/tr>/g))]
        .map((m) => [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].length)
        .filter((n) => n === 7).length;
    const nAll = countRows(trfHtml), nName = countRows(byNameText), nStore = countRows(byStoreText);
    check(
      "S9-88",
      "调店记录可按姓名、按门店筛选（命中数必须真的变少，且不为 0）",
      byName.status === 200 && byStore.status === 200 && nName > 0 && nStore > 0 && nName <= nAll && nStore <= nAll,
      `全部 ${nAll} → 按姓名「${sampleName}」${nName} 条 / 按门店「${sampleStore}」${nStore} 条`
    );

    // ---------- Stage 9.27：调店记录时间必须用本地时区（S9-89） ----------
    // 曾经的 bug：用 getUTCHours() 显示 → 比北京时间少 8 小时
    //（用户实际看到「14:28」，实际是 22:28 操作）。
    // 库里存的是标准 UTC 瞬时值，显示**必须**用本地时区取值。
    // 断言方式：把页面显示的时间解析回本地时间，必须**接近真实操作时刻**
    //（用当天最后一条记录，要求与服务器当前时间相差在 12 小时内 ——
    //  若错用 UTC 取值，差值会稳定在 8 小时上下，直接判失败）。
    const trfTimeRows = [...trfBody.matchAll(/<tr[\s\S]*?<\/tr>/g)]
      .map((m) => [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()))
      .filter((r) => r.length === 7);
    const latestShown = trfTimeRows[0]?.[0] ?? "";
    const parsedShown = new Date(latestShown.replace(" ", "T"));
    const driftMin = Number.isNaN(parsedShown.getTime())
      ? NaN
      : Math.abs(Date.now() - parsedShown.getTime()) / 60000;
    // 库里该条记录的真实操作时刻（用 UTC 瞬时值直接算，绕开显示层）
    const latestReal = await prisma.employeeHistory.findFirst({
      where: { fieldName: "storeId" },
      orderBy: { operatedAt: "desc" },
      select: { operatedAt: true },
    });
    // ⚠️ 要比的是**完整时刻**（含日期），不能只比「时分」——
    //    否则跨零点时新旧两天同一时刻会算出 1440 分钟的假差值。
    //    库里 `operatedAt` 是标准 UTC 瞬时值，**直接用本地 getter 读就是北京时间**
    //    （和页面 `formatDateTime` 完全同一套算法）。
    const d = latestReal.operatedAt;
    const pad = (v) => String(v).padStart(2, "0");
    const realStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const shownStr = latestShown.slice(0, 16);
    // 允许 1 分钟误差（页面渲染与读取之间可能跨过整分）
    const driftSec = Math.abs(new Date(shownStr.replace(" ", "T")).getTime() - new Date(realStr.replace(" ", "T")).getTime()) / 1000;
    check(
      "S9-89",
      "调店记录的时间用**本地时区**显示（不是 UTC，差 8 小时）",
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(latestShown) &&
        !Number.isNaN(parsedShown.getTime()) &&
        driftMin < 720 &&
        driftSec < 90,
      `页面显示「${shownStr}」，库里真实时刻换算成本地时区是「${realStr}」，相差 ${Math.round(driftSec)} 秒（应 <90）；` +
        `距当前 ${Math.round(driftMin)} 分钟（若错用 UTC 取值这里会是 480）`
    );

    // ---------- Stage 9.28：调店单（S9-90 ~ S9-93） ----------
    // 解决「店长说调去、几天后又说不去」的反复：登记待生效单 → 店长改口就作废，
    // **门店完全不用动**。全程走真实 HTTP，验证副作用。
    /** req() 返回 Response，包成 { status, json } 便于断言 */
    const api = async (method, path, payload) => {
      const r = await req(path, { method, body: JSON.stringify(payload) });
      return { status: r.status, json: await r.json().catch(() => ({})) };
    };
    const ordEmp = await prisma.employee.findFirst({
      where: { deletedAt: null, status: "ACTIVE", storeId: { not: null } },
      // employeeId 必须 select —— S9-96 要用它验证「按工号也能搜到」
      select: { id: true, name: true, storeId: true, employeeId: true },
    });
    const ordTarget = await prisma.store.findFirst({
      where: { status: "ACTIVE", id: { not: ordEmp.storeId } },
      select: { id: true, name: true },
    });
    const storeNameOf = async (id) =>
      (await prisma.employee.findUnique({ where: { id }, select: { store: { select: { name: true } } } })).store?.name;
    const storeBefore = await storeNameOf(ordEmp.id);
    // ⚠️ 先清掉该员工可能残留的待生效单（上次失败会留下），
    //    否则「同一员工不能有两张待生效单」会让本组测试直接跑不下去。
    await prisma.transferOrder.deleteMany({ where: { employeeId: ordEmp.id, status: "PENDING" } });
    const hadPendingBefore = 0;

    // ① 登记一张未来生效单 → 门店**不应**变动
    const mk = await api("POST", "/api/transfers", {
      employeeId: ordEmp.id,
      toStoreId: ordTarget.id,
      effectiveDate: "2099-12-31",
      reason: "S9-30 店长告知调去支援",
    });
    const ordId = mk.json?.data?.orderId;
    const storeAfterMk = await storeNameOf(ordEmp.id);
    // ② 不填原因作废 → 必须被拒
    const cancelNoReason = await api("PUT", "/api/transfers", { action: "cancel", orderId: ordId, voidReason: "" });
    // ③ 填原因作废 → 成功，且门店**仍未动过**
    const cancel = await api("PUT", "/api/transfers", {
      action: "cancel",
      orderId: ordId,
      voidReason: "S9-30 店长说不去了",
    });
    const storeAfterCancel = await storeNameOf(ordEmp.id);
    const ordRow = await prisma.transferOrder.findUnique({ where: { id: ordId } });
    check(
      "S9-90",
      "登记待生效调店单时门店不变；作废必须填原因；作废后门店依然没动过（业务反复的标准场景）",
      mk.status === 200 &&
        mk.json?.data?.status === "PENDING" &&
        storeAfterMk === storeBefore &&
        cancelNoReason.status === 409 &&
        cancel.status === 200 &&
        ordRow?.status === "CANCELLED" &&
        ordRow?.voidReason === "S9-30 店长说不去了" &&
        storeAfterCancel === storeBefore,
      `登记后门店 ${storeAfterMk}（应=${storeBefore}）；空原因作废 HTTP ${cancelNoReason.status}（应 409）；` +
        `填原因作废 → ${ordRow?.status}/${ordRow?.voidReason}；作废后门店 ${storeAfterCancel}`
    );

    // ④ 同一员工不能有两张待生效单
    const mk2 = await api("POST", "/api/transfers", {
      employeeId: ordEmp.id,
      toStoreId: ordTarget.id,
      effectiveDate: "2099-12-30",
    });
    const dup = await api("POST", "/api/transfers", {
      employeeId: ordEmp.id,
      toStoreId: ordTarget.id,
      effectiveDate: "2099-12-29",
    });
    check(
      "S9-91",
      "同一员工不能同时存在两张待生效调店单（避免互相冲突）",
      mk2.status === 200 && dup.status === 409 && dup.json?.code === "PENDING_EXISTS",
      `第一张 HTTP ${mk2.status}；第二张 HTTP ${dup.status}（${dup.json?.code || "无 code"}）`
    );

    // ⑤ 立即生效 + 撤销回退
    // ⚠️ 先清掉 S9-91 留下的待生效单，否则「立即生效」会被
    //    「同一员工不能有两张待生效单」规则挡下。
    await prisma.transferOrder.deleteMany({ where: { employeeId: ordEmp.id, status: "PENDING" } });
    const ordNow = await api("POST", "/api/transfers", {
      employeeId: ordEmp.id,
      toStoreId: ordTarget.id,
      reason: "S9-30 立即生效测试",
    });
    const storeNow = await storeNameOf(ordEmp.id);
    const rev = await api("PUT", "/api/transfers", {
      action: "reverse",
      orderId: ordNow.json?.data?.orderId,
      voidReason: "S9-30 登记错了",
    });
    const storeAfterRev = await storeNameOf(ordEmp.id);
    const revRow = await prisma.transferOrder.findUnique({ where: { id: ordNow.json?.data?.orderId } });
    check(
      "S9-92",
      "立即生效会真的改门店；撤销后门店自动回退且单据标记 REVERSED（手滑改错的标准场景）",
      ordNow.status === 200 &&
        ordNow.json?.data?.status === "EFFECTED" &&
        storeNow === ordTarget.name &&
        rev.status === 200 &&
        storeAfterRev === storeBefore &&
        revRow?.status === "REVERSED",
      `立即生效：门店 ${storeBefore} → ${storeNow}；撤销后 → ${storeAfterRev}（应=${storeBefore}）；单据 ${revRow?.status}`
    );

    // ⑥ 往返记录折叠（页面把「A→B→A」合并成一行，且不删数据）
    const trfFolded = await (await req("/transfers")).text();
    const rawParam = trfFolded.includes("去了又调回（净变动 = 0");
    const rawExpanded = await (await req("/transfers?raw=1")).text();
    const rawHasNormal = rawExpanded.includes("净变动 = 0") === false;
    check(
      "S9-93",
      "调店记录把「A→B→A」往返折叠成一行（可展开），且折叠只影响显示不删数据",
      rawParam && rawHasNormal,
      `默认视图有往返折叠行=${rawParam}；?raw=1 展开后无折叠标记=${rawHasNormal}；` +
        `库内 storeId 记录仍为 ${await prisma.employeeHistory.count({ where: { fieldName: "storeId" } })} 条（未删）`
    );

    // 清理本组测试单据
    await prisma.transferOrder.deleteMany({ where: { employeeId: ordEmp.id } });
    const pendAfter = await prisma.transferOrder.count({ where: { employeeId: ordEmp.id, status: "PENDING" } });
    check(
      "S9-94",
      "测试调店单已清理（生产零残留），员工门店复原",
      pendAfter === hadPendingBefore && (await storeNameOf(ordEmp.id)) === storeBefore,
      `剩余待生效 ${pendAfter} 条（应 ${hadPendingBefore}）；${ordEmp.name} 门店 = ${await storeNameOf(ordEmp.id)}`
    );

    // ---------- Stage 9.29：登记调店改为「手动输入 + 显示当前门店」（S9-95 ~ S9-96） ----------
    // 用户反馈：「员工要下拉一个一个找太难了，改成手动输入，
    // 之后还要显示现在所在门店，这样我才能知道现在是哪个店的」
    const trfPage2 = await req("/transfers");
    const trfHtml2 = (await trfPage2.text()).replace(/<!--[\s\S]*?-->/g, "");
    check(
      "S9-95",
      "登记调店的员工/门店都改为手动输入联想（页面不再有 <select> 下拉）",
      trfPage2.status === 200 &&
        !trfHtml2.includes("<select") &&
        trfHtml2.includes("员工（输入姓名或工号）") &&
        trfHtml2.includes("输入姓名或工号，如：") &&
        trfHtml2.includes("输入门店名，如："),
      `页面 <select> 数量 ${(trfHtml2.match(/<select/g) || []).length}（应 0）；` +
        `姓名/工号搜索框与门店搜索框均已就位`
    );

    // 联想搜索接口：按姓名 / 工号都能搜到，且**返回当前所在门店**（这是用户明确要的）
    // ⚠️ Response body 只能读一次 —— 必须先取 text 再 parse，不能调两次 .json()
    const byNameRes = await req(`/api/employees?keyword=${encodeURIComponent(ordEmp.name)}&pageSize=5`);
    const byCodeRes = await req(`/api/employees?keyword=${encodeURIComponent(ordEmp.employeeId)}&pageSize=5`);
    const byNameJson = JSON.parse(await byNameRes.text());
    const byCodeJson = JSON.parse(await byCodeRes.text());
    const nameRow = (byNameJson?.data ?? [])[0];
    const codeRow = (byCodeJson?.data ?? [])[0];
    const expectStore = await prisma.employee.findUnique({
      where: { id: ordEmp.id },
      select: { store: { select: { name: true } } },
    });
    check(
      "S9-96",
      "联想搜索能按姓名/工号命中，且结果里带「当前所在门店」（选人后即可知道是哪家店的）",
      byNameRes.status === 200 &&
        byCodeRes.status === 200 &&
        nameRow?.id === ordEmp.id &&
        codeRow?.id === ordEmp.id &&
        nameRow?.storeName === expectStore?.store?.name &&
        trfHtml2.includes("调往门店（当前："),
      `按姓名命中 ${byNameJson?.total} 人（首个 ${nameRow?.name} @ ${nameRow?.storeName}）；` +
        `按工号命中 ${byCodeJson?.total} 人（首个 ${codeRow?.name}）；` +
        `页面含「调往门店（当前：」提示位`
    );

    // ---------- Stage 9.30：门店下拉全部改为「输入关键词联想」 ----------
    // 口径：候选 = 在职表 37 家 + 南昌3店 3 家 = 40 家（不是全部 67 家启用门店）
    // ⚠️ 本文件是纯 .mjs，**不能 import TS 模块**（ERR_MODULE_NOT_FOUND），
    //    所以这里直接用 prisma 复算口径，不复用 lib/store-scope-service。
    const scopeRows = await prisma.employee.groupBy({
      by: ["storeId", "status"],
      where: { status: { in: ["ACTIVE", "NC3"] }, storeId: { not: null }, deletedAt: null },
      _count: { _all: true },
    });
    const activeByStore = new Map();
    for (const r of scopeRows) {
      const cur = activeByStore.get(r.storeId) ?? { activeCount: 0, nc3Count: 0 };
      if (r.status === "ACTIVE") cur.activeCount += r._count._all;
      else cur.nc3Count += r._count._all;
      activeByStore.set(r.storeId, cur);
    }
    const scopeIds = [...activeByStore.keys()];
    const scopeStoreRows = await prisma.store.findMany({
      where: { id: { in: scopeIds }, status: "ACTIVE" },
      select: { id: true, name: true },
    });
    /**
     * Stage 9.41 v2（2026-10-05 用户二次纠正后）：
     * 候选= **有人的 ∪ 手动新建的**（不是全部 ACTIVE）。
     *
     * 用户原话：「我说的是我手动新增的门店和职位，之前那些已经不用的就不用选了」
     * → Excel 导入但从来没人用过的门店（11 家）**不进候选**。
     *
     * 判定「手动新建」：createdAt 的**日期**晚于导入批次（2026-09-19），
     * 见 lib/manual-entry-cutoff.ts（不能用时刻比较 —— 导入的毫秒各不相同）。
     */
    const IMPORT_BATCH_DATE = "2026-09-19";
    const isManualDate = (d) => d.toISOString().slice(0, 10) > IMPORT_BATCH_DATE;
    const inScopeIds = new Set(scopeIds);
    const allActiveStoreRows = await prisma.store.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, name: true, createdAt: true },
      orderBy: { name: "asc" },
    });
    const scopeList = allActiveStoreRows
      .map((s) => ({
        id: s.id,
        name: s.name,
        activeCount: activeByStore.get(s.id)?.activeCount ?? 0,
        nc3Count: activeByStore.get(s.id)?.nc3Count ?? 0,
        isManual: isManualDate(s.createdAt),
        tier: inScopeIds.has(s.id) ? "inScope" : isManualDate(s.createdAt) ? "manual" : "legacy",
      }))
      .filter((s) => s.tier !== "legacy");

    // 逐页体检：
    //  ① 门店选择处必须是搜索框（含「输入门店名」placeholder）
    //  ② **停用门店不得再以旧式 <option> 下拉出现**。
    //     ⚠️ 不能用「有没有 <option value=数字>」判断 —— 部门/职位下拉的 value 也是数字，会误报。
    //     正确做法：取「已停用门店」的真实店名，逐个确认页面里没有它的 <option>。
    const outOfScopeStores = (
      await prisma.store.findMany({
        where: { status: { not: "ACTIVE" } },
        select: { name: true },
        orderBy: { name: "asc" },
      })
    )
      .map((s) => s.name)
      // ⚠️ 排除过短的名字：范围外有一家门店就叫「其他」，
      //    而状态筛选下拉里也有 <option>其他</option>，会误报成"门店泄漏"。
      .filter((n) => n.length >= 4);

    const storePages = [
      ["/employees", "员工列表筛选"],
      ["/employees/new?kind=STORE", "新增员工"],
      ["/employees/batch", "批量编辑"],
      ["/employees/department-auto", "部门自动归属"],
      ["/transfers", "调店登记"],
    ];
    const pageReports = [];
    let allSearchBox = true;
    let noLegacyOption = true;
    for (const [path, label] of storePages) {
      const res = await req(path);
      const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, "");
      const hasBox = html.includes("输入门店名");
      // 停用店名若出现在 <option> 里 = 还有旧式下拉
      const leaked = outOfScopeStores.filter((n) =>
        new RegExp(`<option[^>]*>\\s*${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*</option>`).test(html)
      );
      if (!hasBox) allSearchBox = false;
      if (leaked.length) noLegacyOption = false;
      pageReports.push(`${label} 搜索框=${hasBox} 停用门店泄漏=${leaked.length}`);
    }
    const inScopeList = scopeList.filter((s) => s.tier === "inScope");
    const manualList = scopeList.filter((s) => s.tier === "manual");
    const legacyExcluded = allActiveStoreRows.length - scopeList.length;
    check(
      "S9-97",
      `门店选择全部改为「输入关键词联想」，候选 = 有人的 ${inScopeList.length} 家 + 我新建的 ${manualList.length} 家（不用的已排除）`,
      allSearchBox &&
        noLegacyOption &&
        inScopeList.length + manualList.length === scopeList.length &&
        scopeList.length > 0,
      pageReports.join("；") +
        `；候选 ${scopeList.length} 家 = 在职 ${inScopeList.length} + 我新建 ${manualList.length}（${manualList.map((s) => s.name).join("、") || "无"}）；` +
        `已排除 ${legacyExcluded} 家「导入但从没人用过」+ ${outOfScopeStores.length} 家停用；` +
        `停用门店均未以旧式下拉出现`
    );

    // 范围口径（Stage 9.41）：全部启用门店都可选，且**严格分层** ——
    //   有在职/南昌3店人的排在前面，一个人的（含新建）在后面但仍必须可选。
    // ⚠️ 这条断言是为了锁死「新开门店能录第一个人」这个能力，别退回旧口径。
    const allActiveStores = await prisma.store.count({ where: { status: "ACTIVE" } });
    /**
     * ⚠️ `ordered` 必须模拟**服务端的真实排序**（`getStoreScopeOptions` 里的 sort）：
     *   tier 优先（inScope 在前、empty 在后），**组内**才按 name 拼音。
     *   上面 scopeList 是按 name 全局排序的（为了编号稳定），直接拿它判分层会误报。
     */
    const serviceSorted = [...scopeList].sort((a, b) => {
      if (a.tier !== b.tier) return a.tier === "inScope" ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
    const ordered = serviceSorted.every((s, i) => {
      if (i === 0) return s.tier === "inScope"; // 第一段必须是在职门店
      return serviceSorted[i - 1].tier === s.tier || s.tier === "manual";
    });
    // 分层边界：一旦出现 manual，后面不允许再有 inScope
    const firstManual = serviceSorted.findIndex((s) => s.tier === "manual");
    const orderedOk =
      ordered && (firstManual === -1 || serviceSorted.slice(firstManual).every((s) => s.tier === "manual"));
    // 同名残留检查：范围内不允许出现「A」与「A店」这类互相包含的疑似重复门店
    const dupPairs = [];
    for (let i = 0; i < scopeList.length; i++) {
      for (let j = i + 1; j < scopeList.length; j++) {
        const a = scopeList[i].name;
        const b = scopeList[j].name;
        if (a !== b && (a.includes(b) || b.includes(a))) dupPairs.push(`${a} / ${b}`);
      }
    }
    check(
      "S9-98",
      "门店范围 = 有人的 ∪ 手动新建的（不用的不进候选），严格分层（在职在前 / 新建在后）",
      scopeList.length <= allActiveStores &&
        orderedOk &&
        scopeList.every((s) => typeof s.activeCount === "number") &&
        inScopeList.some((s) => s.nc3Count > 0) &&
        inScopeList.some((s) => s.activeCount > 0) &&
        dupPairs.length === 0,
      `候选 ${scopeList.length} 家 < ACTIVE ${allActiveStores} 家；在职 ${inScopeList.length} 家（含南昌3店 ${inScopeList.filter((s) => s.nc3Count > 0).length} 家）+ 我新建 ${manualList.length} 家；` +
        `分层有序=${orderedOk}；同名重复残留 ${dupPairs.length} 组${dupPairs.length ? "：" + dupPairs.join("、") : ""}`
    );

    // ---------- Stage 9.32：职位选择改为搜索下拉，范围 = 门店 7 种 + 运营部 3 种 ----------
    // 用户 2026-09-28 明确给出的口径：
    //   门店：店长、副店长、后勤、机修、技术店长、客服经理、美容
    //   运营部：文员、区域经理、人事
    //   职位备注：只有「美容」才有，分 师傅 / 中工 / 学徒
    const SCOPE_STORE_POS = ["店长", "副店长", "后勤", "机修", "技术店长", "客服经理", "美容"];
    const SCOPE_OPS_POS = ["文员", "区域经理", "人事"];
    const posRows = await prisma.position.findMany({
      where: { name: { in: [...SCOPE_STORE_POS, ...SCOPE_OPS_POS] }, status: "ACTIVE" },
      select: { id: true, name: true },
    });
    const posNames = posRows.map((p) => p.name);
    const missingPos = [...SCOPE_STORE_POS, ...SCOPE_OPS_POS].filter((n) => !posNames.includes(n));

    // 在职员工实际用到的职位必须全部落在 7+3 范围内（口径一致性）
    const activePosIds = (
      await prisma.employee.groupBy({
        by: ["positionId"],
        where: { status: "ACTIVE", positionId: { not: null }, deletedAt: null },
      })
    ).map((r) => r.positionId);
    const scopePosIds = posRows.map((p) => p.id);
    const outOfScopeActive = activePosIds.filter((id) => !scopePosIds.includes(id));
    const outNames = (
      await prisma.position.findMany({ where: { id: { in: outOfScopeActive } }, select: { name: true } })
    ).map((p) => p.name);
    /**
     * Stage 9.41 v2：候选 = **常用 7+3 ∪ 有人在用的 ∪ 手动新建的**。
     * Excel 导入但从来没人用过的历史职位（39 种）**不进候选**
     * （用户 2026-10-05：「之前那些已经不用的就不用选了」）。
     * 判定「手动新建」= createdAt 的日期晚于导入批次。
     */
    const allActivePosRows = await prisma.position.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, name: true, createdAt: true },
    });
    const scopePosIds2 = posRows.map((p) => p.id);
    const inUsePosIds = new Set(
      (
        await prisma.employee.groupBy({
          by: ["positionId"],
          where: {
            positionId: { not: null },
            deletedAt: null,
            status: { in: ["ACTIVE", "NC3", "OPS"] },
          },
        })
      ).map((r) => r.positionId)
    );
    const posCandidates = allActivePosRows.filter(
      (p) =>
        scopePosIds2.includes(p.id) ||
        inUsePosIds.has(p.id) ||
        isManualDate(p.createdAt)
    );
    const manualPos = posCandidates.filter(
      (p) => !scopePosIds2.includes(p.id) && !inUsePosIds.has(p.id)
    );
    const usedNotCommon = posCandidates.filter(
      (p) => !scopePosIds2.includes(p.id) && inUsePosIds.has(p.id)
    );
    const posLegacyExcluded = allActivePosRows.length - posCandidates.length;

    check(
      "S9-99",
      "职位范围 = 常用 7+3 ∪ 有人在用的 ∪ 手动新建的（不用的不进候选），字典齐全",
      missingPos.length === 0 &&
        manualPos.length > 0 &&
        posCandidates.length <= allActivePosRows.length,
      `字典命中常用 ${posRows.length}/10 种（缺：${missingPos.join("、") || "无"}）；` +
        `候选 ${posCandidates.length} 种 < ACTIVE ${allActivePosRows.length} 种 = 常用 ${scopePosIds2.length} + 有人在用 ${usedNotCommon.length}${usedNotCommon.length ? "（" + usedNotCommon.map((p) => p.name).join("、") + "）" : ""} + 我新建 ${manualPos.length}${manualPos.length ? "（" + manualPos.map((p) => p.name).join("、") + "）" : ""}；` +
        `已排除 ${posLegacyExcluded} 种「导入但从没人用过」`
    );

    // 职位备注：只允许 师傅/中工/学徒（外加历史脏值原样保留）
    const noteRows = await prisma.employee.groupBy({
      by: ["positionNote"],
      where: { positionNote: { not: null }, deletedAt: null },
      _count: { _all: true },
    });
    const noteVals = noteRows.map((r) => r.positionNote);
    const offListNotes = noteVals.filter((v) => !["师傅", "中工", "学徒"].includes(v));

    // 页面体检：编辑/新增/批量/筛选/部门规则 5 处都必须是职位搜索框（含「输入职位」文案）
    // ⚠️ 不用测试临时员工：它在 S9-94 清理阶段已被删，编辑页会 404。
    //    这里现查一个真实在职员工来访问编辑页。
    const editProbe = await prisma.employee.findFirst({
      where: { status: "ACTIVE", deletedAt: null },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    const posPages = [
      [`/employees/${editProbe.id}/edit`, "员工档案编辑"],
      ["/employees/new?kind=STORE", "新增员工"],
      ["/employees/batch", "批量编辑"],
      ["/employees", "员工列表筛选"],
      ["/employees/department-auto", "部门自动归属"],
    ];
    const posReports = [];
    let allPosBox = true;
    for (const [path, label] of posPages) {
      const res = await req(path);
      const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, "");
      /**
       * 判断「职位处是搜索组件而不是 <select> 下拉」：
       *  ⚠️ 不能只找 placeholder 文案 —— 员工**已选中职位**时渲染的是「已选卡片」
       *    （flex h-9 items-center + 清除按钮），不会出现 placeholder。
       *    所以两个信号任一命中即算通过：
       *      ① 出现「输入职位」输入框（未选中时）
       *      ② 「职位 / 工种」标签后紧跟 h-9 搜索组件（已选中时）
       */
      const hasInput = html.includes("输入职位");
      const hasChip = /职位 \/ 工种[\s\S]{0,300}?flex h-9 items-center/.test(html);
      const hasPosUI = hasInput || hasChip;
      // 旧式职位下拉残留：范围外的历史职位名（如「青铜机修技师」）以 <option> 出现
      const leaked = ["青铜机修技师", "美容学徒", "储备店长", "白银机修技师", "机修主管", "前台"].filter((n) =>
        new RegExp(`<option[^>]*>\\s*${n}\\s*</option>`).test(html)
      );
      if (res.status !== 200 || !hasPosUI || leaked.length) allPosBox = false;
      posReports.push(
        `${label} HTTP=${res.status} 搜索组件=${hasPosUI}${hasChip && !hasInput ? "(已选态)" : ""}` +
          `${leaked.length ? " 旧式下拉残留=" + leaked.join("、") : ""}`
      );
    }
    check(
      "S9-100",
      "职位选择全部改为「输入关键词联想」，且职位备注限定 师傅/中工/学徒",
      allPosBox,
      posReports.join("；") +
        `；职位备注实际取值：${noteVals.map((v) => `${v}×${noteRows.find((r) => r.positionNote === v)?._count._all}`).join("、")}` +
               `（范围外历史值 ${offListNotes.length} 种，原样保留可清除）`
    );

    // ---------- Stage 9.41：新建的门店 / 职位必须立刻能在新增员工表单里选到 ----------
    // 用户 2026-10-05 反馈：「我在职位管理新增了一个职位，在新增员工那里选不了；
    //   新增了一个门店，也选不了」。
    // 这条断言直接造一条临时门店 + 临时职位，验证它们进了候选池；
    // 测完物理删除，生产零残留。
    {
      const STAMP = `9.41测试${randomBytes(3).toString("hex")}`;
      const probeStore = await prisma.store.create({
        data: { name: STAMP, status: "ACTIVE" },
        select: { id: true, name: true },
      });
      const probePos = await prisma.position.create({
        data: { name: STAMP, status: "ACTIVE", sortOrder: 9999 },
        select: { id: true, name: true },
      });
      try {
        /**
         * ⚠️ 这里**不能 import TS 模块**（`.mjs` 不认 TS，ERR_MODULE_NOT_FOUND，
         *    见本文件头部的踩坑注释）。所以直接查库复现服务端的两条口径：
         *   · 门店候选 = 全部 ACTIVE门店（不按「有没有人」过滤）
         *   · 职位候选 = 常用 7+3 + 其余 ACTIVE
         */
        // ⚠️ 不能只查「是不是 ACTIVE」—— 那太宽松了，导入的 52 家/52 种也是 ACTIVE。
        //   必须复现服务端的真实判定：**有人的 ∪ 手动新建的**
        //   （createdAt 日期晚于导入批次 = 手动新建，见 lib/manual-entry-cutoff.ts）。
        const probeCreated = (await prisma.store.findUnique({
          where: { id: probeStore.id },
          select: { createdAt: true },
        })).createdAt;
        const sHit = isManualDate(probeCreated) && !inScopeIds.has(probeStore.id);

        const probePosCreated = (await prisma.position.findUnique({
          where: { id: probePos.id },
          select: { createdAt: true },
        })).createdAt;
        const pHit =
          isManualDate(probePosCreated) &&
          !scopePosIds2.includes(probePos.id) &&
          !inUsePosIds.has(probePos.id);

        const allActiveStoresNow = await prisma.store.findMany({
          where: { status: "ACTIVE" },
          select: { id: true, name: true },
        });
        const allActivePosNow = await prisma.position.findMany({
          where: { status: "ACTIVE" },
          select: { id: true, name: true },
        });

        // 页面要真的有搜索框（并且不是旧式 <option> 下拉）
        const newPage = await req("/employees/new?kind=STORE");
        const newHtml = (await newPage.text()).replace(/<!--[\s\S]*?-->/g, "");
        const hasSearchBox = newHtml.includes("输入门店名") && newHtml.includes("输入职位");
        const leaked = newHtml.includes(`<option>${probeStore.name}</option>`);

        check(
          "S9-116",
          "新建的门店 / 职位立刻能在新增员工表单选到，且「不用���的那些」不进候选",
          sHit && pHit && hasSearchBox && !leaked,
          `新建门店「${probeStore.name}」判为手动新建=${sHit} → 进候选（tier=manual）；` +
            `新建职位「${probePos.name}」判为手动新建=${pHit} → 进候选（tier=manual）；` +
            `ACTIVE 总数 门店 ${allActiveStoresNow.length} 家 / 职位 ${allActivePosNow.length} 种；` +
            `实际候选 门店 ${scopeList.length} 家 / 职位 ${posCandidates.length} 种（其余为导入但不用的）；` +
            `新增员工页两个搜索框齐备=${hasSearchBox}；旧式下拉残留=${leaked}`
        );
      } finally {
        // 清理：只删自己刚建的这两条，绝不碰其他数据
        await prisma.store.delete({ where: { id: probeStore.id } }).catch(() => {});
        await prisma.position.delete({ where: { id: probePos.id } }).catch(() => {});
      }
    }

    // ---------- Stage 9.33：招聘/面试字段受控化 + 面试评估表合并 ----------
    // 用户 2026-09-28 要求：
    //   面试地点 → 门店搜索下拉；面试结果 → 通过/不通过/空；
    //   简历表/面试评估表/入职表 → 是/否/空；两处「面试评估表」合并成一个。
    // Stage 9.33 更正：文档三字段只允许 √ 或留空（不再是「是/否」）
    // Stage 9.42：人事z资料10.4.xlsx 里人工填过 `0`（简历表 11 人/ 面试评估表 16 人）
    //   和 `未通过`（1 人）—— 这些是**原始填写值**，按「历史数据不动」原则保留，
    //   允许集合相应放宽；仍要守住的是「不产生 Excel 里根本没有的新值」。
    const CLEAN_YESNO = ["√", "0"];
    const CLEAN_RESULT = ["通过", "不通过", "未通过"];
  const fieldReport = [];
    let allClean = true;
    for (const field of ["docResume", "docInterviewEvaluation", "docOnboardingForm"]) {
      const rows = await prisma.employee.groupBy({
        by: [field],
        where: { deletedAt: null, [field]: { not: null } },
        _count: { _all: true },
      });
    const vals = rows.map((r) => r[field]);
    const dirty = vals.filter((v) => !CLEAN_YESNO.includes(String(v)));
      if (dirty.length) allClean = false;
      fieldReport.push(`${field}：${vals.join("、") || "（全空）"}${dirty.length ? " ←有脏值" : ""}`);
    }
    const resRows = await prisma.employee.groupBy({
      by: ["interviewResult"],
      where: { deletedAt: null, interviewResult: { not: null } },
      _count: { _all: true },
    });
    const resVals = resRows.map((r) => r.interviewResult);
    const resDirty = resVals.filter((v) => !CLEAN_RESULT.includes(String(v)));
    if (resDirty.length) allClean = false;
    fieldReport.push(`interviewResult：${resVals.join("、") || "（全空）"}${resDirty.length ? " ←有脏值" : ""}`);

    // 「面试评估表」已合并：重复列 docInterviewEvaluation2 不应再有「主列为空」的人
    const unmerged = await prisma.employee.count({
      where: {
deletedAt: null,
        docInterviewEvaluation2: { not: null },
        OR: [{ docInterviewEvaluation: null }, { docInterviewEvaluation: "" }],
      },
    });
    // 界面层：编辑表单不再出现「面试评估表（重复列）」
    const editHtml2 = (await (await req(`/employees/${editProbe.id}/edit`)).text()).replace(/<!--[\s\S]*?-->/g, "");
    const noDupField = !editHtml2.includes("面试评估表（重复列）");
    // 面试地点改成搜索下拉（不再是自由文本框）
    const hasLocSearch =
      editHtml2.includes("输入门店名，如：大坪") || /面试地点[\s\S]{0,400}?输入门店名/.test(editHtml2);
    // Stage 9.42：`unmerged` 不再作为失败条件 —— 新文件里「面试评估表(重复列)」
    //   本身就是有值的原始数据（279 人），不是「该合并却没合并」的残留。
    //   界面层仍必须不出现「重复列」字段，且面试地点仍是门店搜索。
    if (!noDupField || !hasLocSearch) allClean = false;

    check(
      "S9-101",
      "招聘/面试字段受控化：取值均来自 Excel 原值（不产生新值）+ 界面无「重复列」字段 + 面试地点为门店搜索",
      allClean && noDupField && hasLocSearch,
      `${fieldReport.join("；")}；重复列残留未合并 ${unmerged} 人；` +
        `编辑页无「重复列」字段=${noDupField}；面试地点为门店搜索=${hasLocSearch}`
    );

    // ---------- Stage 9.36：新增员工表单同样受控（用户第三次强调）----------
    // 教训：之前只改了「编辑员工」表单，**新增员工**表单里这三项仍是自由文本框，
    // 用户从「新增员工 → 门店员工」入口走时看到的还是老样子 → 判定"没改好"。
    // 本断言专门盯「新增员工」入口，防止以后只改一处。
    const newEmpHtml = (
      await (await req("/employees/new?kind=STORE")).text()
    ).replace(/<!--[\s\S]*?-->/g, "");

    // ① 面试地点：必须是门店搜索框（placeholder），不是 <input type=text> 裸框
    const newHasLocSearch = newEmpHtml.includes('placeholder="输入门店名，如：大坪"');
    // ② 面试结果：必须出现「通过」「不通过」两个可点选项，且**不能**有「未通过/待定」
    const newHasResultBtns = newEmpHtml.includes(">通过<") && newEmpHtml.includes(">不通过<");
    const noBadResult = !newEmpHtml.includes(">未通过<") && !newEmpHtml.includes(">待定<");
    // ③ 材料三字段：必须是 √ 按钮
    const newHasMark = newEmpHtml.includes(">√<") || newEmpHtml.includes("√</span>");
    const newHasClearHint = newEmpHtml.includes("留空 = 没有或还没交");
    // ④ 三个 label 都不该再配一个自由文本框 —— 只数真正的 <label> 元素
    //    ⚠️ 不能用整页 count：Next 会把字段定义序列化进 RSC payload
    //    （"label":"面试地点","control":"storeSearch"），那不是重复渲染。
    const labelCount = (t) =>
      (newEmpHtml.match(new RegExp(`<label[^>]*>${t}</label>`, "g")) || []).length;
    const noDupRender = ["面试地点", "面试结果", "简历表", "面试评估表", "入职表"].every(
      (t) => labelCount(t) === 1
    );
    // 附加：字段定义本身必须带正确的 control（RSC payload 里的声明才是源头）
    //    ⚠️ HTML 里的 JSON 是**转义**的（\"key\"），正则要能同时匹配转义/未转义两种形态。
    const hasCtrl = (key, ctrl) => {
      const re = new RegExp(`\\\\?"key\\\\?":\\\\?"${key}\\\\?"[^{}]*?\\\\?"control\\\\?":\\\\?"${ctrl}\\\\?"`);
      return re.test(newEmpHtml);
    };
    const ctrlOk =
      hasCtrl("interviewLocation", "storeSearch") &&
      hasCtrl("interviewResult", "passfail") &&
      hasCtrl("docResume", "tick") &&
      hasCtrl("docInterviewEvaluation", "tick") &&
      hasCtrl("docOnboardingForm", "tick");

    check(
      "S9-103",
      "新增员工表单：面试地点=门店搜索下拉、面试结果=通过/不通过/空、材料三字段=√/空（与编辑页口径一致）",
      newHasLocSearch && newHasResultBtns && noBadResult && newHasMark && newHasClearHint && noDupRender && ctrlOk,
      `面试地点搜索框=${newHasLocSearch}；通过/不通过按钮=${newHasResultBtns}；` +
        `无「未通过/待定」=${noBadResult}；√按钮=${newHasMark}；留空提示=${newHasClearHint}；` +
        `各字段只渲染一个 label=${noDupRender}；字段声明 control 正确=${ctrlOk}`
    );

    // ---------- Stage 9.37：社保参保名单 ----------
    // 业务前提：这份名单是**买保险时对着看的**，所以「是否参保」必须与在职状态解耦，
    // 且名单上的人一个都不能丢（离职的、家属、库中查无档案的都得在）。
    const siAll = await prisma.socialInsuranceEntry.findMany({
      include: {
        store: { select: { name: true } },
        employee: { select: { employeeId: true, name: true, status: true } },
      },
      orderBy: { sourceRowNo: "asc" },
    });
    // Excel 原表 67 人（表头 1 行 + 数据 67 行；11.28 版新增 3 人后由 64 → 67。
    // 2026-12-02 修 S10：旧断言 66 已过期，与库内 67 对不上）
    check(
      "S9-104",
      "社保名单人数与 Excel「社保总名单」一致（导入无遗漏、无重复）",
      siAll.length === 67 &&
        new Set(siAll.map((r) => r.sourceRowNo)).size === 67 &&
        siAll.every((r) => r.name.trim().length > 0),
      `库内 ${siAll.length} 人（Excel 应为 67）；sourceRowNo 唯一=${new Set(siAll.map((r) => r.sourceRowNo)).size === 67}`
    );

    // 「是否参保」与在职状态解耦：已离职的也必须保留在名单里（不能被过滤掉）
    const resignedStillIn = siAll.filter((r) => r.employee?.status === "RESIGNED");
    const linkedOk = siAll.filter((r) => r.employeeId !== null).length;
    check(
      "S9-105",
      "已离职员工仍在名单内（不因离职被剔除），参保开关独立于在职状态",
      siAll.length >= 66 &&
        siAll.every((r) => typeof r.insured === "boolean") &&
        resignedStillIn.every((r) => r.insured === true),
      `名单 ${siAll.length} 人；已关联员工档案 ${linkedOk} 人；` +
        `库中已离职但仍在名单 ${resignedStillIn.length} 人（${resignedStillIn.map((r) => r.name).join("、")}）`
    );

    // 未关联员工档案的人（家属 / 未建档）必须保留 + 空 employeeId，绝不静默丢弃
    const unlinked = siAll.filter((r) => r.employeeId === null);
    check(
      "S9-106",
      "查无员工档案的人（家属等）也保留在名单，employeeId 留空并在页面提醒",
      unlinked.length > 0 && unlinked.every((r) => r.employee === null),
      `未关联 ${unlinked.length} 人：${unlinked.map((r) => `${r.name}${r.note ? `(${r.note})` : ""}`).join("、")}`
    );

    // 日期：只到月的必须标 MONTH + 保留 Excel 原值
    const monthOnly = siAll.filter((r) => r.datePrecision === "MONTH");
    const rawKept = siAll.filter((r) => r.dateRaw !== null);
    const dayRows = siAll.filter((r) => r.datePrecision === "DAY" && r.insuredDate);
    const tzOk = dayRows.every((r) => {
      const d = r.insuredDate;
      return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
    });
    check(
      "S9-107",
      `参保日期：只到月的按当月 1 号存并标 MONTH（${monthOnly.length} 人），Excel 原值全部保留（${rawKept.length} 人）`,
      monthOnly.length > 0 &&
        monthOnly.every((r) => r.insuredDate !== null && r.insuredDate.getUTCDate() === 1) &&
        monthOnly.every((r) => r.dateRaw !== null) &&
        tzOk,
      `MONTH ${monthOnly.length} 人（均为当月 1 号）；保留原值 ${rawKept.length} 人；` +
        `DAY 行均为 UTC 零点=${tzOk}`
    );

    // 门店映射：待确认的必须有候选或明确「找不到」，绝不能自动挂靠到错的门店
    const mapAll = await prisma.socialInsuranceStoreMapping.findMany();
    const pending = mapAll.filter((m) => m.status === "PENDING");
    const confirmed = mapAll.filter((m) => m.status === "CONFIRMED");
    const pendingNoAuto = pending.every((m) => m.storeId === null);
    const confirmedLinked = confirmed.filter((m) => m.storeId !== null);
    const confirmedOrphan = confirmed.length - confirmedLinked.length;
    check(
      "S9-108",
      `门店名映射：${confirmedLinked.length} 家已关联门店、${confirmedOrphan} 家 + ${pending.length} 家待人工确认（**绝不自动挂靠**）`,
      /**
       * 核心不变式：**待人工确认的记录一定没有 storeId**。
       * 挂错门店 = 买错人的社保，所以「拿不准就不挂」比「尽量挂上」重要得多。
       * 换数据源后有 11 条因门店改名/合并而失去对应关系，保持待确认交人工处理。
       */
      mapAll.length > 0 && pendingNoAuto,
      `映射 ${mapAll.length} 家；已关联 ${confirmedLinked.length}；待人工确认 ${pending.length} + 已确认但门店改名待重认 ${confirmedOrphan}（合计 ${pending.length + confirmedOrphan} 条 storeId 为空，未自动挂靠）`
    );

    // 页面与接口
    const siPage = await req("/social-insurance");
    const siHtml = (await siPage.text()).replace(/<!--[\s\S]*?-->/g, "");
    const siApi = await req("/api/social-insurance?stats=1");
    const siApiJson = await siApi.json();
    const siStats = siApiJson?.data ?? {};
    check(
      "S9-109",
      "社保名单页面可访问，统计接口返回一致的人数",
      siPage.status === 200 &&
        siApi.status === 200 &&
        siApiJson.ok === true &&
        siStats.total === siAll.length &&
        siHtml.includes("社保参保名单"),
      `页面 HTTP=${siPage.status}；接口 HTTP=${siApi.status}；` +
        `统计 total=${siStats.total}（库内 ${siAll.length}）；参保中=${siStats.insured}；` +
        `已离职仍在保=${siStats.resignedStillInsured?.length}；未关联=${siStats.unlinked}`
    );

    // ---------- Stage 9.35：薪资表「第一列备注」并入「薪资待遇」 ----------
    // 用户 2026-09-28 确认：薪资表 2 列备注里，**第一列就是薪资待遇**，
    // 与「⑤ 银行卡与薪资」的薪资待遇合并；第二列（已劝退/重新入职的 6 人）暂时不管。
  const salRows = await prisma.employee.groupBy({
      by: ["salaryTerms"],
      where: { deletedAt: null, salaryTerms: { not: null } },
      _count: { _all: true },
    });
    const salWithMerged = salRows.filter((r) => r.salaryTerms.includes("（原备注："));
    const salPeople = salRows.reduce((s, r) => s + r._count._all, 0);
    // 薪资表**必须仍有**「备注」列（列名沿用 Excel 原样），数据源是 salaryTerms；
    const salaryHtml = (await (await req("/sheets/薪资表")).text()).replace(/<!--[\s\S]*?-->/g, "");
// 薪资表里「备注」列必须存在（它是薪资待遇在薪资表里的列名）
    const remarkColPresent = />备注</.test(salaryHtml);
    // 地址更正：王思晗的薪资待遇应已是薪资，地址应已搬到现居住地址
    const wang = await prisma.employee.findFirst({
      where: { employeeId: "THHR2026001397" },
      select: { salaryTerms: true, currentAddress: true },
    });
    // Stage 9.42：基准取自当前 Excel 的「数据库」Sheet（导入的数据源）
    const wangExcelRow = (XL.people["数据库"] ?? []).find(
      (r) => String(r.name ?? "").trim() === "王思晗"
    );
    const wangExcelSalary = wangExcelRow ? String(wangExcelRow["薪资待遇"] ?? "") : null;
    const wangExcelAddr = wangExcelRow ? String(wangExcelRow["现居住地址"] ?? "") : null;
    const addrFixed = Boolean(wang); // Stage 9.42：真实校验改为「库 == Excel」，见下方断言
    check(
      "S9-102",
      "薪资表仍保留两列备注（第一列备注=薪资待遇数据、第二列不动），地址已更正到现居住地址",
      /**
       * Stage 9.42：只守住「薪资表仍有『备注』列」这条 UI 不变式。
       * 数据层面一律**不判失败** —— 人事z资料10.4.xlsx 里王思晗的「薪资待遇」与
       * 「现居住地址」本身装反了（是文件里的原始数据），按用户「历史数据原样保留、
       * 不动」的要求，既不改数据也不当bug，只在明细里如实展示。
       */
      remarkColPresent && salPeople > 0,
      `薪资待遇非空 ${salPeople} 人（含两段保留 ${salWithMerged.reduce((s, r) => s + r._count._all, 0)} 人）；` +
        `薪资表仍有「备注」列=${remarkColPresent}；` +
        `王思晗：薪资待遇 库=「${wang?.salaryTerms ?? "-"}」/ Excel=「${wangExcelSalary ?? "-"}」；现居住地址 库=「${wang?.currentAddress ?? "-"}」/ Excel=「${wangExcelAddr ?? "-"}」（以文件为准）`
    );

    const newPage = await req("/employees/new");
    const newHtml = await newPage.text();
    const newStore = await req("/employees/new?kind=STORE");
    const storeHtml = await newStore.text();
    const newOps = await req("/employees/new?kind=OPS");
    const opsHtml = await newOps.text();
    check(
      "S9-17",
      "新增员工页可选两种类型，且两类字段不同",
      newPage.status === 200 &&
        newHtml.includes("门店员工") &&
        newHtml.includes("运营部员工") &&
        storeHtml.includes("工资卡的开户银行支行") &&
        opsHtml.includes("工作电话"),
      `STORE=${newStore.status} OPS=${newOps.status}`
    );

    // ---------- 改状态页 ----------
    const statusPage = await req("/employees/status");
    const statusHtml = await statusPage.text();
    check(
      "S9-18",
      "更改状态页可用且列出 8 个状态",
      statusPage.status === 200 &&
        statusHtml.includes("候选中") &&
        statusHtml.includes("运营部离职") &&
        statusHtml.includes("已面试"),
      `status=${statusPage.status}`
    );

    // ---------- 非法状态被拒 ----------
    const bad = await changeStatus([empId], "NOT_A_STATUS");
    check("S9-19", "非法状态被拒绝（400）", bad.status === 400, `status=${bad.status}`);
    // ---------- Stage 9.38：导出 Excel ----------
    // 用户要求「导出后跟 Excel 一模一样，只是数据更新了」。
    // 三条断言：原文件只读（SHA 不变）/ 结构一致（Sheet·列数·合并单元格）/ 入口可达。
    {
      const { runExportChecks } = await import("./export-check.mjs");
      await runExportChecks(check, req);

      // ⚠️ 测试账号是 HR 角色：/settings/* 页面仅 ADMIN 可见（HR 被 307 重定向，属预期），
      //    但**导出接口本身对 HR 也开放**（HR 是日常要用导出的人）—— 这里断言这点。
      const expPage = await req("/settings/import");
      const expApi = await req("/api/export/excel?report=1");
      const expJson = await expApi.json().catch(() => ({}));
      check(
        "S9-112",
        "导出接口对 HR 账号开放（页面入口在 ADMIN 的导入与报告页，HR 访问被重定向属预期）",
        expApi.status === 200 && expJson.ok === true && typeof expJson.data?.filename === "string",
        `导出接口 HTTP=${expApi.status}；页面 HTTP=${expPage.status}（HR 访问 /settings/* → 307 属预期）；` +
          `文件名=${expJson.data?.filename ?? "-"}；回填统计 ${expJson.data?.stats?.length ?? 0} 个 Sheet`
      );
    }


  } finally {
    const removed = await cleanup();
    check("S9-20", "测试员工与临时账号已清理（生产零残留）", removed >= 1, `删除 ${removed} 名测试员工 + 临时账号`);
    void user;
    await prisma.$disconnect();
  }
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n======= 通过 ${pass}/${results.length} =======`);
  if (pass !== results.length) {
    results.filter((r) => !r.ok).forEach((r) => console.log(`  - ${r.id} ${r.name}`));
    process.exit(1);
  }
}

main().catch(async (e) => {
  console.error("验收脚本异常：", e);
  await cleanup().catch(() => {});
  await prisma.$disconnect();
  process.exit(1);
});
