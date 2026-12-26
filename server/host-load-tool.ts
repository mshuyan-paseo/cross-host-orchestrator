import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { QueryCancelled } from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import { formatHostLoadLine, normalizeHostPolicy, type HostLoadService } from "./host-load.ts";
import type { DoorbellScheduler, DoorbellToolResult } from "./doorbell-scheduler.ts";
import { hostPolicyInputSchema, schedulerWeightSchema, type SchedulerWeight } from "../shared/scheduler.ts";
import { HOST_RESERVATION_TTL_MS, HOST_WARMUP_MS, TASK_CPU_CORES_BUFFER, TASK_MEMORY_BUFFER_MB, type TaskWeight } from "./elastic-scheduler.ts";
import { HOST_ROLE_PROFILES } from "./capacity-signal.ts";

/**
 * R151 — the ONE atomic dispatch scheduler tool `list_host_load`.
 *
 * Top-level filters (weight / hostPolicy / requireZeroDsh) apply uniformly to the query result,
 * the synchronous 20s claim reservation and the one-shot waitKey doorbell binding. The tool stays
 * strictly read-only unless claim:true (legacy intent:"dispatch") or a doorbell mutation is asked.
 */

export interface ListHostLoadToolOptions {
  service: HostLoadService;
  scheduler?: DoorbellScheduler;
}

const RED_LINE = "严禁为了等自己派出的运行中子会话而传 waitKey";
const WARMUP_SECONDS = HOST_WARMUP_MS / 1000;
const RESERVATION_SECONDS = HOST_RESERVATION_TTL_MS / 1000;
const TASK_BUFFER_COPY = `${TASK_MEMORY_BUFFER_MB.light}/${TASK_MEMORY_BUFFER_MB.normal}/${TASK_MEMORY_BUFFER_MB.heavy}MB`;
const TASK_CORES_COPY = `${TASK_CPU_CORES_BUFFER.light}/${TASK_CPU_CORES_BUFFER.normal}/${TASK_CPU_CORES_BUFFER.heavy}核`;
const pct = (ratio: number): string => `${Math.round(ratio * 100)}%`;
const roleCopy = (role: "interactive" | "worker"): string => {
  const profile = HOST_ROLE_PROFILES[role];
  return `${profile.role} ${profile.baseReserveMB}MB + 警戒缓冲 ${profile.alertMemBufferMB}MB（CPU 警戒 ${pct(profile.alertCpuThreshold)} / 准入 ${pct(profile.admitThreshold)} / 停派 ${pct(profile.stopThreshold)}，内存警戒线 ${profile.baseReserveMB + profile.alertMemBufferMB}MB）`;
};
const ROLE_RESERVE_COPY = `${roleCopy("interactive")} / ${roleCopy("worker")}`;

const TOOL_DESCRIPTION = [
  "跨主机派单的唯一原子调度工具（没有第二个调度工具）：实时汇总登记目标主机的纯内存物理事实（CPU 短窗/60s 均线、真实可用内存、运行会话数 runningCount、dsh-managed 运行数 dshRunningCount），由纯函数弹性引擎给出唯一推荐顺序 recommendedOrder 与每机 reason。",
  `入参全部可选：weight=light|normal|heavy（默认 heavy，与旧 taskWeight 默认一致）。唯一虚拟账本同时记内存与 CPU 核：待派任务与每笔未核销活跃占位权重恒 w=1.0，分别全额计入 ${TASK_BUFFER_COPY} 与 ${TASK_CORES_COPY}；已观测在跑活跃会话按连续线性衰减权重 w=clamp01(1-servedMs/${WARMUP_SECONDS}000ms)（0s=100%，10s=50%，满${WARMUP_SECONDS}s=0%成熟稳态不重复扣费）同时计入虚拟内存与虚拟核数，占位与真实落地会话按 claimedAt 顺序严格 1对1 核销（1 个新会话最多核销 1 笔占位，其余占位继续全额记账）。角色参数单一权威：${ROLE_RESERVE_COPY}。同一投影驱动三件事：virtualMemMB=Σ(w×内存缓冲)、virtualCores=Σ(w×CPU核缓冲)，projectedMemAvailMB=availMemMB-virtualMemMB，projectedCpu60s=clamp01(cpuAvg60s+virtualCores/cpuCores) 用于硬准入（投影 CPU≥准入关闭；真实 60s 均线≥停派或外部 full 才硬停），projectedCpuPeak=max(cpuAvg60s,可选5s短窗cpuShortRatio缺省退化为60s)+virtualCores/cpuCores 仅用于警惕区突发减速绝不硬停；inAlertZone=(projectedCpuPeak≥警戒 或 projectedMemAvailMB≤基础保留+警戒缓冲)，needCooldown=inAlertZone||feedback.phase==="half_open"，仅当 needCooldown 且仍有热身/占位节拍时才返回 warming「警惕区冷却中」，充裕区(!needCooldown)跳过阻断 0秒直接放行（残余热身不锁充裕区），5s 毛刺回落使 inAlertZone=false 时下一拍立即解除冷却；half_open 仍严格单路试探，probeInFlight 或未核销 probe 占位时绝不连发第 2 路。净余排名同步使用投影值 netFreeCores=max(0,cpuCores×(1-projectedCpu60s))、netFreeMemGB=max(0,(projectedMemAvailMB-baseReserveMB)/1024)，连发后自动下调该机得分均衡负载；hostPolicy={include?,exclude?}（按 serverId 或已登记主机 label 归一化匹配）作为顶层统一过滤条件，同时作用于查询结果、${WARMUP_SECONDS}s claim 占位与 waitKey 门铃绑定，杜绝想等公司-pc 却误占家-pc；requireZeroDsh=true 时仅 dshRunningCount===0 的主机可承接（零 DSH 升级窗口）；claim=true 时同步原子领走匹配第 1 名的 ${WARMUP_SECONDS}s线性衰减虚拟账本占位 + 警惕区动态冷却，若同时传 waitKey 还会原子清掉本主控同 waitKey 旧门铃（绝不触碰其他 waitKey 或其他主控）；waitKey 为去首尾空白后的非空短键（<=64 字符，如 R141），当匹配可承接主机数为 0 时在同一次调用内原子挂上/刷新 (本主控, waitKey) 一次性门铃并绑定完全相同的 weight/hostPolicy/requireZeroDsh；匹配可承接主机>=1 时不挂铃并清理同 waitKey 旧铃。每主控最多同时挂 4 个不同 waitKey，第 5 个返回结构化 DOORBELL_LIMIT 错误且不破坏已有门铃；waitLabel 为详情面板可见的简短中文说明（限 80 字符并脱敏）；clearWaitKey 显式取消本主控指定 waitKey（"*" 清空本主控全部），绝不跨主控越权。本地占位 TTL=${RESERVATION_SECONDS}s 与热身窗同源。`,
  "一次性门铃语义：目标机会话结束/退出/归档边沿即时评估、秒级响铃；纯 CPU/内存自然回落需连续 2 拍满足才响；响后即焚且同一拍同一主控多个满足的门铃合并为 1 条精炼唤醒；1 个空位只按 FIFO 唤醒最前 1 个匹配主控；同 (主控,waitKey) 响后 60s 冷却；仅主控存活、未归档且 idle>=2s 时以 activeTurnBehavior:\"queue\" 投递（绝不 interrupt）；挂铃满 60 分钟无空位时存活主控收到 1 次终态超时提示，已归档/消失静默清理；全局暂停不丢铃。",
  `红线（必须遵守）：${RED_LINE}——子会话完成已有原生回调唤醒，本工具只用于“已有随时可派任务、且唯一瓶颈是目标主机当前无空位”的场景。`,
].join("\n");

function cancelledText(): AgentToolResult {
  return {
    isError: true,
    text: "查询已被宿主取消（回合取消、会话关闭或插件停用），已停止等待本次负载结果，也不会挂铃或领锁。",
  };
}

function doorbellText(outcome: DoorbellToolResult): string {
  if (!outcome.ok) return `[一次性门铃] 请求被拒绝（${outcome.code ?? "ERROR"}）：${outcome.message ?? "未知原因"}`;
  switch (outcome.action) {
    case "armed":
      return `[一次性门铃] 已挂铃 ${outcome.waitKey}（${outcome.label}）：目标主机出现空位时会一次性排队唤醒；请勿在本轮空等。`;
    case "refreshed":
      return `[一次性门铃] 已刷新门铃 ${outcome.waitKey}（${outcome.label}）。`;
    case "not_needed":
      return "[一次性门铃] 当前已有匹配的可承接主机，无需挂铃；如同 waitKey 存在旧铃已清理。";
    case "cleared":
      return `[一次性门铃] 已取消本主控门铃 ${outcome.waitKey ?? ""}。`;
    case "cleared_all":
      return "[一次性门铃] 已取消本主控全部门铃。";
    default:
      return "";
  }
}

export function createListHostLoadTool({ service, scheduler }: ListHostLoadToolOptions) {
  return defineAgentTool({
    name: "list_host_load",
    title: "查看跨主机实时负载并原子领锁 / 挂一次性空位门铃",
    description: TOOL_DESCRIPTION,
    input: z
      .object({
        weight: schedulerWeightSchema.optional(),
        taskWeight: z.enum(["light", "heavy"]).optional(),
        requireLocal: z.boolean().optional(),
        claim: z.boolean().optional(),
        intent: z.enum(["inspect", "dispatch"]).optional(),
        hostPolicy: hostPolicyInputSchema.optional(),
        requireZeroDsh: z.boolean().optional(),
        waitKey: z.string().optional(),
        waitLabel: z.string().optional(),
        clearWaitKey: z.string().optional(),
      })
      .strict(),
    async execute(input, context: AgentToolContext): Promise<AgentToolResult> {
      const signal = context.signal;
      if (signal?.aborted) return cancelledText();
      try {
        const weightRaw: unknown = input.weight ?? input.taskWeight ?? "heavy";
        const weight = (schedulerWeightSchema.safeParse(weightRaw).success ? weightRaw : "heavy") as SchedulerWeight;
        const requireZeroDsh = input.requireZeroDsh === true;
        const policy = normalizeHostPolicy(input.hostPolicy);
        const snapshot = await service.getSnapshot(context.paseo, {
          controllerAgentId: context.agent?.id ?? null,
          fresh: true,
          signal,
          taskWeight: weight as TaskWeight,
          requireLocal: input.requireLocal === true,
          hostPolicy: policy,
          requireZeroDsh,
        });
        if (snapshot.error !== undefined) {
          return { isError: true, text: snapshot.error, structuredContent: snapshot };
        }
        scheduler?.observeSnapshot(snapshot);
        const claimRequested = input.claim === true || input.intent === "dispatch";
        let resultSnapshot = snapshot;
        if (claimRequested) {
          const candidate = snapshot.recommendedOrder[0];
          const claim = candidate
            ? service.tryClaimDispatch(candidate.serverId, weight as TaskWeight)
            : { granted: false, taskWeight: weight as TaskWeight, reason: "暂无可承接主机" };
          resultSnapshot = { ...snapshot, claim };
        }
        const claimLine = resultSnapshot.claim
          ? `\n[跨主机预派] ${
              resultSnapshot.claim.granted
                ? `${resultSnapshot.claim.hostLabel ?? resultSnapshot.claim.serverId}（${weight}）${resultSnapshot.claim.reason}；到期 ${resultSnapshot.claim.claim?.expiresAt ?? ""}`
                : `未预约：${resultSnapshot.claim.reason}`
            }`
          : "";

        let doorbellOutcome: DoorbellToolResult | null = null;
        if (input.waitKey !== undefined || input.clearWaitKey !== undefined) {
          if (!scheduler) {
            doorbellOutcome = { ok: false, action: "error", code: "SCHEDULER_UNAVAILABLE", message: "一次性门铃调度器未启用" };
          } else {
            scheduler.attachPaseo(context.paseo);
            try {
              await scheduler.restore(context.paseo);
            } catch {
              // Restore validation is best-effort; never block the caller's own request.
            }
            doorbellOutcome = scheduler.applyToolDoorbell({
              controllerAgentId: context.agent?.id ?? null,
              controllerTitle: context.agent?.title ?? null,
              clearWaitKey: input.clearWaitKey,
              waitKey: input.waitKey,
              waitLabel: input.waitLabel,
              weight,
              hostPolicy: { include: policy.include, exclude: policy.exclude },
              requireZeroDsh,
              hasAcceptableHosts: snapshot.recommendedOrder.length > 0,
              paseo: context.paseo,
            });
          }
        }
        const withDoorbell = doorbellOutcome ? { ...resultSnapshot, doorbell: doorbellOutcome } : resultSnapshot;
        if (doorbellOutcome && !doorbellOutcome.ok) {
          return {
            isError: true,
            text: formatHostLoadLine(snapshot) + (claimLine ?? "") + `\n${doorbellText(doorbellOutcome)}`,
            structuredContent: withDoorbell,
          };
        }
        const doorbellLine = doorbellOutcome ? `\n${doorbellText(doorbellOutcome)}` : "";
        return {
          text: `${formatHostLoadLine(snapshot)}${claimLine}${doorbellLine}\n${JSON.stringify(withDoorbell, null, 2)}`,
          structuredContent: withDoorbell,
        };
      } catch (error) {
        if (error instanceof QueryCancelled || signal?.aborted) return cancelledText();
        return { isError: true, text: `读取跨主机实时负载失败：${sanitizeErrorText(error)}` };
      }
    },
  });
}
