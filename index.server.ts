import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelAddAccountRpc,
  completeAddAccountRpc,
  controlAutoSwitchRpc,
  deleteAccountRpc,
  getStateRpc,
  saveAccountRpc,
  setAccountDisabledRpc,
  startAddAccountRpc,
  stateEventsSub,
  switchAccountRpc,
  updateAutoSwitchConfigRpc,
} from "./shared/contracts";
import {
  isAgyProvider,
  SwitcherService,
  type FailedTurnInspection,
  type PaseoAgyAgentInfo,
} from "./server/service";
import { createAntigravityUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  let latestPaseo: PaseoApi | null = null;
  const capturePaseo = (paseo: PaseoApi) => {
    latestPaseo = paseo;
  };

  const service = new SwitcherService(undefined, undefined, {
    paseo: {
      async listAgyAgents(): Promise<PaseoAgyAgentInfo[]> {
        if (!latestPaseo) return [];
        const res = await latestPaseo.agents.list({
          includeBackground: true,
          filter: {
            includeArchived: false,
            includeBackground: true,
            includeInternal: true,
          },
          page: { limit: 100 },
        });
        return res.entries
          .filter((entry) => isAgyProvider(entry.agent.provider))
          .map((entry) => {
            const agent = entry.agent;
            const bgFlag = Boolean((agent as { background?: boolean }).background);
            const runningBgCount =
              agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
            return {
              id: agent.id,
              title: agent.title ?? null,
              status: agent.status,
              model: agent.model ?? null,
              background: bgFlag,
              runningBackgroundWorkCount: runningBgCount,
              pendingPermission: agent.attentionReason === "permission",
              updatedAt: agent.updatedAt ?? null,
              lastUserMessageAt: agent.lastUserMessageAt ?? null,
            };
          });
      },
      async reloadAgent(agentId: string): Promise<void> {
        if (!latestPaseo) return;
        await latestPaseo.agents.ref(agentId).reload();
      },
      async inspectFailedTurn(
        agentId: string,
        turnId: string | null,
      ): Promise<FailedTurnInspection | null> {
        if (!latestPaseo) return null;
        try {
          const page = await latestPaseo.agents.ref(agentId).timeline.refetch({
            direction: "tail",
            limit: 1,
            wholeTurns: true,
          });
          const entries = turnId
            ? page.entries.filter((entry) => entry.turnId === turnId)
            : page.entries;
          const hasPartialToolWork = entries.some((entry) => entry.item.type === "tool_call");
          return {
            hasPartialToolWork,
            lastUserMessageAt: page.agent?.lastUserMessageAt ?? null,
          };
        } catch {
          return null;
        }
      },
      async sendMessage(agentId: string, text: string): Promise<void> {
        if (!latestPaseo) return;
        await latestPaseo.agents.ref(agentId).send(text);
      },
      async notify(input: { title: string; body: string; key?: string }): Promise<void> {
        await server.notifications.send(input);
      },
    },
  });

  void service.initialize().catch(() => undefined);

  const resolveAgentModel = async (paseo: PaseoApi, agentId: string): Promise<string | null> => {
    try {
      const ref = paseo.agents.ref(agentId);
      const currentModel = ref.current()?.model;
      if (currentModel) return currentModel;
      const fetched = await ref.refresh();
      return fetched?.agent.model ?? null;
    } catch {
      return null;
    }
  };

  const hookCleanups = [
    // 切换互斥闸门（waits: true）：切号临界区内新打开的 agy 会话自动等待写完校验后再启动
    server.addHook("agent.open.before", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      if (isAgyProvider(payload.request.provider)) {
        await service.waitForSwitchBarrier(ctx.signal);
      }
    }),
    server.addHook("agent.turn.before", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      if (!isAgyProvider(payload.agent.provider)) return;
      const model = await resolveAgentModel(ctx.paseo, payload.agent.id);
      await service.handleAgentTurnBefore({
        agentId: payload.agent.id,
        provider: payload.agent.provider,
        model,
        title: payload.agent.title,
      });
    }),
    server.addHook("agent.turn.after", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      if (!isAgyProvider(payload.agent.provider)) return;
      const model = await resolveAgentModel(ctx.paseo, payload.agent.id);
      await service.handleAgentTurnAfter({
        agentId: payload.agent.id,
        provider: payload.agent.provider,
        turnId: payload.turnId,
        outcome: payload.outcome,
        model,
      });
    }),
    server.addHook("agent.permission.before", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      await service.handleAgentPermissionBefore({
        agentId: payload.agent.id,
        provider: payload.agent.provider,
        title: payload.agent.title,
      });
    }),
    server.addHook("agent.permission.after", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      await service.handleAgentPermissionAfter({
        agentId: payload.agent.id,
        provider: payload.agent.provider,
      });
    }),
    server.addHook("agent.close.after", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      await service.handleAgentClosed({
        agentId: payload.agent.id,
        provider: payload.agent.provider,
      });
    }),
    server.addHook("agent.archive.after", async (payload, ctx) => {
      capturePaseo(ctx.paseo);
      await service.handleAgentClosed({
        agentId: payload.agent.id,
        provider: payload.agent.provider,
      });
    }),
  ];

  server.handle(getStateRpc, async (input, ctx) => {
    capturePaseo(ctx.paseo);
    return service.getState(input);
  });
  server.handle(saveAccountRpc, async ({ alias }, ctx) => {
    capturePaseo(ctx.paseo);
    return service.saveCurrentAccount(alias);
  });
  server.handle(switchAccountRpc, async ({ accountId, reloadIdleSessions }, ctx) => {
    capturePaseo(ctx.paseo);
    return service.switchAccount(accountId, { reloadIdleSessions });
  });
  server.handle(deleteAccountRpc, async ({ accountId }, ctx) => {
    capturePaseo(ctx.paseo);
    return service.deleteAccount(accountId);
  });
  server.handle(setAccountDisabledRpc, async ({ accountId, disabled }, ctx) => {
    capturePaseo(ctx.paseo);
    return service.setAccountDisabled(accountId, disabled);
  });
  server.handle(updateAutoSwitchConfigRpc, async (input, ctx) => {
    capturePaseo(ctx.paseo);
    return service.updateAutoSwitchConfig(input);
  });
  server.handle(controlAutoSwitchRpc, async (input, ctx) => {
    capturePaseo(ctx.paseo);
    return service.controlAutoSwitch(input);
  });
  server.handle(startAddAccountRpc, async (_input, ctx) => {
    capturePaseo(ctx.paseo);
    return service.startAddAccount();
  });
  server.handle(completeAddAccountRpc, async (input, ctx) => {
    capturePaseo(ctx.paseo);
    return service.completeAddAccount(input);
  });
  server.handle(cancelAddAccountRpc, async ({ loginId }, ctx) => {
    capturePaseo(ctx.paseo);
    return service.cancelAddAccount(loginId);
  });

  // 实时推送自动切号倒计时、顺延与完成状态到所有已连接客户端
  server.handle(stateEventsSub, (_input, ctx) => {
    capturePaseo(ctx.paseo);
    const unsubscribe = service.subscribe((event) => {
      if (!ctx.signal.aborted) {
        void ctx.push(event).catch(() => undefined);
      }
    });
    ctx.signal.addEventListener("abort", unsubscribe, { once: true });
  });

  server.registerUsageSource(createAntigravityUsageSource(service));

  return async () => {
    for (const cleanup of hookCleanups) {
      cleanup();
    }
    await service.dispose();
  };
}
