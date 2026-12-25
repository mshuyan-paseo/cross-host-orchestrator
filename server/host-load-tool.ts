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
    title: "查看跨主机实时负载、弹性容量与推荐派单顺序",
    description:
      "只读：一次调用实时汇总设置中登记的全部在线目标主机当前活跃会话负载（绝不写死主机名），并整合目标机自治上报的真实硬件余量（CPU 核数/60s 均值、可用内存、基础保留内存、净剩余核数与 2GB 桶）、45s 单机启动节拍锁、指数退避与半开试探恢复，按纯函数双闭环引擎给出推荐排序和每机一行中文推荐理由（reason）。返回保留 R115 全部字段：按 runningCount 升序的主机列表、最空闲的 recommendedTargets、空闲主机 idleTargets、低负载/可承接主机 lowLoadTargets 与 canAcceptTargets、hasSlack/loadGap、imbalanced 倾斜判定、controllerRunningCount/totalRunningCount 与 controllerRunningSignature；新增 recommendedOrder/dispatchOrder、elasticSummary、每机 elasticState、telemetryStatus、cpuCores、cpuAvg60s、availMemMB、memHeadroomMB、netFreeCores、reason。可选参数 taskWeight（light/heavy，默认 heavy）与 requireLocal（默认 false，仅锁定首选主机）。目标机无采集或指标过时（TTL 90s）时平滑保守降级（仅 0 在跑可接 1 路）；离线、被禁用或查询失败/超时的目标被排除并如实标注；计数截断主机标 truncated:true 且不参与推荐；单机失败不影响其它主机，所有错误与主机标签均已脱敏。显式调用始终绕过短 TTL 缓存返回最新实时数据（与在途扫描单飞），有严格有界超时，不做任何修改；context.signal 取消让本次调用立即返回。收到结果后：优先派给 recommendedOrder 第一名；只要存在空闲或低负载可承接主机，立即检查未开工、可拆分或原本在等忙机而可改派的任务——能跑就当轮立即派出给推荐承接主机，绝不让任务空等、主机空转，也不要继续堆向高负载或饱和主机。",
    input: z
      .object({
        taskWeight: z.enum(["light", "heavy"]).optional(),
        requireLocal: z.boolean().optional(),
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
        return {
          text: `${formatHostLoadLine(snapshot)}\n${snapshot.elasticSummary}\n${JSON.stringify(snapshot, null, 2)}`,
          structuredContent: snapshot,
        };
      } catch (error) {
        if (error instanceof QueryCancelled || signal?.aborted) return cancelledText();
        return { isError: true, text: `读取跨主机实时负载失败：${sanitizeErrorText(error)}` };
      }
    },
  });
}
