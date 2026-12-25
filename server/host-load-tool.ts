import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { QueryCancelled } from "./target-host-client.ts";
import { sanitizeErrorText } from "./sanitize.ts";
import { formatHostLoadLine, type HostLoadService } from "./host-load.ts";

/**
 * R115 — 只读工具 `list_host_load`：主控派单前一次调用拿到全部已登记目标主机的实时负载、
 * 最空闲推荐主机与倾斜判定。显式调用始终 fresh（绕过 2.5s 去重缓存，仍与在途实时扫描单飞）。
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
    title: "查看跨主机实时负载与推荐派单主机",
    description:
      "只读：一次调用实时汇总设置中登记的全部在线目标主机当前活跃会话负载（绝不写死主机名），返回按 runningCount 升序排列的主机列表、最空闲的 recommendedTargets、空闲主机 idleTargets（running===0）、低负载/可承接主机 lowLoadTargets 与 canAcceptTargets（不只 0 路空闲，running 最小或明显低于最忙主机的在线主机都算可承接）、hasSlack/loadGap、imbalanced 倾斜判定、controllerRunningCount（本主控派出的在跑子会话数）/ totalRunningCount（主机全部在跑/初始化中会话数）与 controllerRunningSignature（本主控自有在跑子会话签名）。离线、被禁用或查询失败/超时的目标会被排除在排序、推荐与可承接判定之外并如实标注，绝不当作空闲；分页被截断或 hasMore=true 却缺少 nextCursor 的主机只给出不完整下界并标 truncated:true 与告警，同样不进入任何推荐/可承接列表、不参与提醒判定；单机失败不影响其它主机，所有错误与主机标签均已脱敏。显式调用始终绕过短 TTL 缓存返回最新实时数据（与在途实时扫描单飞），每次查询都有严格有界超时，不做任何修改；context.signal 取消会让本次调用立即返回，共享在途扫描仅在最后一个调用方取消或插件停用时才真正中止并释放远端连接。收到结果后：只要存在空闲或低负载可承接主机，立即检查是否存在未开工、可拆分或原本在等忙机而可改派的任务——能跑就当轮立即派出给推荐承接主机（recommendedTargets；低负载候选见 lowLoadTargets/canAcceptTargets），绝不让任务空等、主机空转，也不要继续堆向高负载主机。",
    input: z.object({}).strict(),
    async execute(_input, context: AgentToolContext): Promise<AgentToolResult> {
      const signal = context.signal;
      if (signal?.aborted) return cancelledText();
      try {
        const snapshot = await service.getSnapshot(context.paseo, {
          controllerAgentId: context.agent?.id ?? null,
          fresh: true,
          signal,
        });
        if (snapshot.error !== undefined) {
          return { isError: true, text: snapshot.error, structuredContent: snapshot };
        }
        return {
          text: `${formatHostLoadLine(snapshot)}\n${JSON.stringify(snapshot, null, 2)}`,
          structuredContent: snapshot,
        };
      } catch (error) {
        if (error instanceof QueryCancelled || signal?.aborted) return cancelledText();
        return { isError: true, text: `读取跨主机实时负载失败：${sanitizeErrorText(error)}` };
      }
    },
  });
}
