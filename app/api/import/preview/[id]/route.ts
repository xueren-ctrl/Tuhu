import { NextResponse } from "next/server";
import {
  VersionConflictError,
  FileChangedError,
  ConvergenceError,
  commitPreview,
  discardPreview,
  getPreview,
} from "@/lib/import-preview-service";
import { operatorFromRequest } from "@/lib/operator";
import { requireApiUser } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/import/preview/:id —— 查看预览明细（含完整 Diff） */
export async function GET(req: Request, ctx: Ctx) {
  const auth = await requireApiUser(req);
  if (auth instanceof Response) return auth;
  try {
    const { id } = await ctx.params;
    const data = await getPreview(id);
    if (!data) return NextResponse.json({ ok: false, error: "预览批次不存在" }, { status: 404 });
    return NextResponse.json({ ok: true, data });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}

/** DELETE /api/import/preview/:id —— 丢弃（不写入任何数据） */
export async function DELETE(req: Request, ctx: Ctx) {
  const auth = await requireApiUser(req);
  if (auth instanceof Response) return auth;
  try {
    const { id } = await ctx.params;
    const data = await discardPreview(id);
    return NextResponse.json({ ok: true, data });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 400 });
  }
}

/**
 * POST /api/import/preview/:id —— 确认写入
 *
 * 查询参数 retry=1 表示「只重试上一次失败的项目」。
 *
 * 状态机：PENDING → COMMITTING → SUCCESS / PARTIAL / FAILED
 *  - 有失败时**绝不**返回成功：HTTP 207（多状态码语义）并附失败明细；
 *  - 预览后数据库被改动 → 409，要求重新生成预览。
 */
export async function POST(req: Request, ctx: Ctx) {
  const auth = await requireApiUser(req);
  if (auth instanceof Response) return auth;
  try {
    const { id } = await ctx.params;
    const url = new URL(req.url);
    const retry = url.searchParams.get("retry") === "1";
    // 2026-11-29 S1f/M1：提交放行入口——查询参数 ?allowMisaligned=1 时坏行跳过；
    // 默认不传即阻断。前端需提供确认入口后传此参数。
    const allowMisaligned = url.searchParams.get("allowMisaligned") === "1";
    const data = await commitPreview({ id, operator: await operatorFromRequest(req), retry, allowMisaligned });

    // 有失败项：用 207 明确告诉调用方「不是全部成功」，避免前端误判为成功
    // 2026-12-03 OpenCode 复查 R2：文案用累计已写入数，不用本轮数——
    // 重试时本轮可能为 0，但之前尝试已写入，报 0 条会误导。
    // 2026-12-04 OpenCode 复查 N2：标签也按累计数推导——累计为 0 时批次
    // 状态是 FAILED，不能再写「部分成功」，否则直接调接口的调用方会拿到
    // 与批次状态不一致的文案。
    // 2026-12-04 直接 API 复查：207 按惯例表示「部分成功」，累计为 0 时
    // 文案是「写入失败」会与状态码拧巴——响应体加机器可读的 batchStatus，
    // 调用方按它判断，不用解析中文文案。
    if (data.failed > 0) {
      const written = data.cumulativeWritten ?? data.updated + data.created;
      const label = written > 0 ? "部分成功" : "写入失败";
      const batchStatus = written > 0 ? "PARTIAL" : "FAILED";
      return NextResponse.json(
        { ok: false, error: `${label}：成功 ${written} 条，失败 ${data.failed} 条`, batchStatus, data },
        { status: 207 }
      );
    }
    // 2026-12-04 直接 API 复查：207 分支有了 batchStatus，成功分支也加
    // 一个对称的 batchStatus: "OK"，调用方按统一字段判断，不用再区分
    // 207 才有、200 没有。
    return NextResponse.json({ ok: true, batchStatus: "OK", data });
  } catch (e) {
    if (e instanceof VersionConflictError) {
      return NextResponse.json({ ok: false, error: e.message, code: "VERSION_CONFLICT" }, { status: 409 });
    }
    if (e instanceof FileChangedError) {
      return NextResponse.json({ ok: false, error: e.message, code: "FILE_CHANGED" }, { status: 409 });
    }
    // 2026-12-03 B2 跟进（OpenCode 复查 S1）：收敛失败时员工改动已提交，
    // 批次已补偿为可重试状态。返回 207 + 部分结果，让前端显示重试入口，
    // 而不是 400 无数据（前端会在 400 路径上对 undefined 取 updated 而崩溃）。
    // 2026-12-04 全功能测试 T1：这条 207 也要带 batchStatus——常规 207
    // 有 PARTIAL/FAILED、成功 200 有 "OK"，只有这里漏了；用与常规 207
    // 同一表达式推导，调用方按统一字段判断。
    if (e instanceof ConvergenceError) {
      const written = e.result.cumulativeWritten ?? e.result.updated + e.result.created;
      const batchStatus = written > 0 ? "PARTIAL" : "FAILED";
      return NextResponse.json(
        { ok: false, error: e.message, code: "CONVERGENCE_FAILED", batchStatus, data: e.result },
        { status: 207 }
      );
    }
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 400 });
  }
}
