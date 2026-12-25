import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { QueryCancelled } from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import { formatHostLoadLine, type HostLoadService } from "./host-load.ts";

/**
 * R115/R123 — `list_host_load`: fresh bounded real-time load + the single elastic-engine
 * recommendation authority. Without `claim:true` (or `intent:"dispatch"`) it is strictly
 * read-only with zero side effects. With the claim hint it synchronously reserves the top
 * admitted host for 45s in this plugin instance (pending buffer + pacing; half-open probe slot),
 * returning the claim outcome alongside the snapshot.
 */

export interface ListHostLoadToolOptions {
  service: HostLoadService;
}

function cancelledText(): AgentToolResult {
  return {
    isError: true,
    text: "查询已被宿主取消（回合取消、会话关闭或插件停用），已停止等待本次负载结果；共享中的在途扫描仅在无其他调用方等待或插件停用时才中止并释放远端连接。",
  };
}

export function createListHostLoadTool({ service }: ListHostLoadToolOptions) {
  return defineAgentTool({
    name: "list_host_load",
    title: "查看跨主机实时负载、弹性容量与推荐派单顺序",
    description:
      "默认严格只读、零副作用：一次调用实时汇总设置中登记的全部在线目标主机当前活跃会话负载（绝不写死主机名），并整合目标机自治上报的真实硬件余量（CPU 核数/60s 均值、可用内存、基础保留内存、净剩余核数与 2GB 桶）、由真实会话 createdAt/status/lastError 观测推导的 45s 单机启动节拍锁、45→90→180→300s 指数退避与半开试探恢复，按纯函数双闭环引擎给出唯一推荐排序和每机一行中文推荐理由（reason）。新引擎是唯一派单权威：recommendedTargets/lowLoadTargets/canAcceptTargets/hasSlack/imbalanced 均由 admitted 的 recommendedOrder 派生；idleTargets 与 runningCount 仅会话数观测，不代表可派。返回保留 R115 全部形状：主机列表、recommendedTargets、idleTargets、lowLoadTargets、canAcceptTargets、hasSlack/loadGap、imbalanced、controllerRunningCount/totalRunningCount、controllerRunningSignature，并新增 recommendedOrder/dispatchOrder、elasticSummary、每机 elasticState、telemetryStatus、cpuCores、cpuAvg60s、availMemMB、memHeadroomMB、netFreeCores、runningBufferMB、pendingBufferMB、pendingTaskBufferMB、requiredMemMB、reason。可选参数：taskWeight（light/heavy，默认 heavy；待派任务自身内存缓冲 512/2048MB 计入准入与净内存）、requireLocal（默认 false，仅锁定首选主机）、claim（默认 false；仅 claim:true 或 intent:\"dispatch\" 时在返回前同步原子预约当前推荐第一名 45s，返回 claim 授予/拒绝原因；同一插件实例并发不会重复占用半开名额，不调用 claim 时观测推导仍在下次扫描生效）。目标机无采集、指标过时/未来/时钟异常或内存回退口径时平滑保守降级（仅 0 在跑可接 1 路）；离线、被禁用或查询失败/超时的目标被排除并如实标注；计数截断主机标 truncated:true 且不参与推荐；单机失败不影响其它主机，所有错误与主机标签均已脱敏。显式调用始终绕过短 TTL 缓存返回最新实时数据（与在途扫描单飞），有严格有界超时；context.signal 取消让本次调用立即返回。收到结果后：只按 recommendedOrder 派单，优先第一名；只要存在可承接主机，立即检查未开工、可拆分或原本在等忙机而可改派的任务——能跑就当轮立即派出，绝不让任务空等、主机空转，也不要继续堆向饱和/巡航/退避主机。",
    input: z
      .object({
        taskWeight: z.enum(["light", "heavy"]).optional(),
        requireLocal: z.boolean().optional(),
        claim: z.boolean().optional(),
        intent: z.enum(["inspect", "dispatch"]).optional(),
      })
      .strict(),
    async execute(input, context: AgentToolContext): Promise<AgentToolResult> {
      const signal = context.signal;
      if (signal?.aborted) return cancelledText();
      try {
        const snapshot = await service.getSnapshot(context.paseo, {
          controllerAgentId: context.agent?.id ?? null,
          fresh: true,
          signal,
          taskWeight: input.taskWeight ?? "heavy",
          requireLocal: input.requireLocal === true,
        });
        if (snapshot.error !== undefined) {
          return { isError: true, text: snapshot.error, structuredContent: snapshot };
        }
        const taskWeight = input.taskWeight ?? "heavy";
        const claimRequested = input.claim === true || input.intent === "dispatch";
        let resultSnapshot = snapshot;
        if (claimRequested) {
          const candidate = snapshot.recommendedOrder[0];
          const claim = candidate
            ? service.tryClaimDispatch(candidate.serverId, taskWeight)
            : { granted: false, taskWeight, reason: "暂无可承接主机" };
          resultSnapshot = { ...snapshot, claim };
        }
        const claimLine = resultSnapshot.claim
          ? `\n[跨主机预派] ${
              resultSnapshot.claim.granted
                ? `已预约 ${resultSnapshot.claim.hostLabel ?? resultSnapshot.claim.serverId}（${taskWeight}，45s观察期，已计入待派缓冲与节拍锁，到期 ${resultSnapshot.claim.claim?.expiresAt ?? ""}）`
                : `未预约：${resultSnapshot.claim.reason}`
            }`
          : "";
        return {
          text: `${formatHostLoadLine(snapshot)}${claimLine}\n${JSON.stringify(resultSnapshot, null, 2)}`,
          structuredContent: resultSnapshot,
        };
      } catch (error) {
        if (error instanceof QueryCancelled || signal?.aborted) return cancelledText();
        return { isError: true, text: `读取跨主机实时负载失败：${sanitizeErrorText(error)}` };
      }
    },
  });
}
