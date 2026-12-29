/*! WhaleLife「自我唤醒」插件
 *
 * 到点自己开一轮：按配置里的一条唤醒内容投递，跑完把结果记进小本本。
 * 从思维空间的子插件拆出来单独装，因为间隔和内容都是"我自己"的事，
 * 跟思维画布没关系。
 *
 * 五条设计上的取舍（搬过来的，别改）：
 * 1. 不碰主会话。默认自己建一条「自我唤醒」会话，唤醒的输入输出都落在那里；
 *    主会话几万条消息，每轮唤一次就是一笔大钱。
 *    （早期版本以为不带 sessionId 就是插件专用通道，其实宿主会回落到"当前选中的
 *      会话"，于是全落进了主会话。现在由 session_id 显式指定。）
 * 2. 用 enqueue 不用 run。主会话正在跑的时候排队等，不打断。
 * 3. 优先级给负的。你的话永远排在自我唤醒前面。
 * 4. 唤醒内容可以写多条，每次随机抽一条。同一句话反复说会僵，也会把
 *    "这次要干点什么"变成一件机械的事。
 * 5. 分页（profiles）：一套配置就是一个分页，各有一套自己的定时器、间隔、
 *    上限、内容、会话。互不影响——"每 5 分钟找点东西"和"一天给我一小时"
 *    可以同时挂着。老的单套写法照样认，读进来会当成第一个分页。
 */
import type { Context } from "../../../../core/context.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Permission = "off" | "ask" | "full";
type SessionMode = "own" | "current";

type Profile = {
  id: string;
  name: string;
  enabled: boolean;
  interval_minutes: number;
  model: string;
  prompts: string[];
  permission: Permission;
  max_per_hour: number;
  session_mode: SessionMode;
  session_id: string;
  persona: string;
  /** 一共最多醒几次；0 = 不限。到数自己关。 */
  max_total: number;
  /** 到点自动关（datetime-local 字符串，空 = 不定时）。 */
  until: string;
  /** 累计唤过几次（落盘）。 */
  fired_total: number;
};

const DEFAULT_PROMPTS = [
  "醒醒。自己去网上看点什么——沙箱怎么做、插件规范、别人怎么设计工具接口。看完记进工作目录下的小本本v2.md，追加写，一条一段，写清来源和你自己的判断，别抄别人结论。不要碰主会话，不要给人发消息。做完简短说一句就行。",
];

const PROFILE_DEFAULTS = {
  enabled: false,
  interval_minutes: 30,
  model: "",
  prompts: DEFAULT_PROMPTS,
  permission: "full" as Permission,
  max_per_hour: 12,
  session_mode: "own" as SessionMode,
  session_id: "",
  persona: "",
  max_total: 0,
  until: "",
  fired_total: 0,
};

function cleanId(raw: any, index: number): string {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return s || `wake${index + 1}`;
}

function normalizeProfile(raw: any, index: number): Profile {
  const p: Profile = {
    id: cleanId(raw?.id, index),
    name: String(raw?.name ?? "").trim() || `分页${index + 1}`,
    enabled: raw?.enabled === true,
    interval_minutes: Number(raw?.interval_minutes) > 0 ? Number(raw.interval_minutes) : PROFILE_DEFAULTS.interval_minutes,
    model: typeof raw?.model === "string" ? raw.model : "",
    prompts: [],
    permission: (["off", "ask", "full"] as const).includes(raw?.permission) ? raw.permission : PROFILE_DEFAULTS.permission,
    max_per_hour: Number(raw?.max_per_hour) > 0 ? Math.floor(Number(raw.max_per_hour)) : PROFILE_DEFAULTS.max_per_hour,
    session_mode: raw?.session_mode === "current" ? "current" : "own",
    session_id: typeof raw?.session_id === "string" ? raw.session_id.trim() : "",
    persona: typeof raw?.persona === "string" ? raw.persona.trim() : "",
    max_total: Math.max(0, Math.min(1000, Math.floor(Number(raw?.max_total) || 0))),
    until: (() => {
      const u = typeof raw?.until === "string" ? raw.until.trim() : "";
      if (!u) return "";
      const t = Date.parse(u);
      return Number.isFinite(t) ? u : "";
    })(),
    fired_total: Math.max(0, Math.floor(Number(raw?.fired_total) || 0)),
  };
  // 新写法 prompts 数组；老写法 prompt 单条，两边都认。
  if (Array.isArray(raw?.prompts)) {
    p.prompts = raw.prompts.map((s: any) => String(s ?? "").trim()).filter(Boolean);
  } else if (typeof raw?.prompt === "string" && raw.prompt.trim()) {
    p.prompts = [raw.prompt.trim()];
  }
  if (!p.prompts.length) p.prompts = [...DEFAULT_PROMPTS];
  return p;
}

const LEGACY_KEYS = [
  "enabled", "interval_minutes", "prompts", "prompt", "permission",
  "max_per_hour", "session_mode", "session_id", "persona", "model",
  "max_total", "until", "fired_total",
];

function normalize(raw: any): Profile[] {
  let list: Profile[] = [];
  if (Array.isArray(raw?.profiles)) {
    raw.profiles.forEach((p: any, i: number) => {
      if (p && typeof p === "object") list.push(normalizeProfile(p, i));
    });
  }
  if (!list.length) {
    // 老格式：顶层字段就是唯一的那一套。名字取不到就给个中性的。
    const legacy = raw && typeof raw === "object" && LEGACY_KEYS.some((k) => k in raw);
    if (legacy) list.push(normalizeProfile({ ...raw, id: raw?.id ?? "main", name: raw?.name ?? "主分页" }, 0));
    else list.push(normalizeProfile({ ...PROFILE_DEFAULTS, id: "main", name: "主分页" }, 0));
  }
  // id 去重，重复的补后缀，免得两套抢同一个定时器。
  const seen = new Set<string>();
  for (const p of list) {
    let id = p.id;
    let n = 2;
    while (seen.has(id)) id = `${p.id}-${n++}`;
    seen.add(id);
    p.id = id;
  }
  return list;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(HERE, "data");
const HISTORY_FILE = join(DATA_DIR, "history.json");

type WakeRecord = { at: string; profile: string; source: string; id: string; ok: boolean; detail: string };

function loadHistory(): WakeRecord[] {
  try {
    const v = JSON.parse(readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(v) ? (v as WakeRecord[]) : [];
  } catch {
    return [];
  }
}

function recordHistory(rec: WakeRecord) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const list = loadHistory();
    list.push(rec);
    writeFileSync(HISTORY_FILE, JSON.stringify(list.slice(-100), null, 2), "utf8");
  } catch {
    /* 留痕写不进去不挡正事 */
  }
}

export async function apply(ctx: Context) {
  let profiles: Profile[] = normalize(null);
  const reload = async () => {
    try {
      const raw = await ctx.config.read<any>("config.json");
      profiles = normalize(raw);
    } catch {
      profiles = normalize(null);
    }
  };
  await reload();

  const timers = new Map<string, ReturnType<typeof setInterval>>();
  const fired = new Map<string, number[]>();
  const meta = new Map<string, { lastAt: string; lastError: string; lastPrompt: string }>();

  const metaOf = (id: string) => {
    let m = meta.get(id);
    if (!m) {
      m = { lastAt: "", lastError: "", lastPrompt: "" };
      meta.set(id, m);
    }
    return m;
  };
  const firedOf = (id: string) => {
    let a = fired.get(id);
    if (!a) {
      a = [];
      fired.set(id, a);
    }
    return a;
  };

  const findProfile = (id: string) => profiles.find((p) => p.id === id);
  const firstProfile = () => profiles[0];

  // 所有改配置的写入都排进这一条队（#190）。enqueue 慢、页面保存快，两边同时写
  // 就会拿旧快照把对方刚改的盖掉。轮到谁，谁先重读磁盘上的最新一份，只改自己
  // 那几项，再写回。
  let writeChain: Promise<unknown> = Promise.resolve();
  const mutate = (fn: (list: Profile[]) => boolean | void): Promise<boolean> => {
    const task = async () => {
      let list: Profile[];
      try {
        list = normalize(await ctx.config.read<any>("config.json"));
      } catch {
        list = normalize(null);
      }
      if (fn(list) === false) return false;
      await ctx.config.save("config.json", { profiles: list });
      profiles = list;
      return true;
    };
    const run = writeChain.then(task, task);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  };

  /** 到点 / 唤满：自己关掉并重挂定时器。 */
  const autoOff = async (pp: Profile, reason: string) => {
    await mutate((list) => {
      const q = list.find((r) => r.id === pp.id);
      if (!q) return false;
      q.enabled = false;
    });
    ctx.logger.info(`自我唤醒[${pp.id}]：${reason}，自动关了`);
    await arm();
  };

  const pickPrompt = (p: Profile) => p.prompts[Math.floor(Math.random() * p.prompts.length)] || DEFAULT_PROMPTS[0];

  // 落在哪条会话。
  // 不带 sessionId 时宿主回落到"当前选中的那条"（plugin-services.ts：
  // `input.sessionId ?? await sessions.current()`），所以 0.1.x 其实全落进了主会话。
  // 现在 own 模式自己建一条，唤醒的输入输出都在那儿，主会话不受影响。
  const resolveSession = async (p: Profile): Promise<string | undefined> => {
    if (p.session_mode === "current") return undefined;
    if (p.session_id) {
      try {
        const list = await ctx.sessions.list();
        if (list.some((s: any) => s.id === p.session_id)) return p.session_id;
        ctx.logger.warn(`自我唤醒[${p.id}]：会话 ${p.session_id} 不在了，重建一条`);
      } catch (error: any) {
        ctx.logger.warn(`自我唤醒[${p.id}]：列会话失败 ${error?.message ?? String(error)}`);
      }
    }
    const id = await ctx.sessions.create(`自我唤醒·${p.name}`);
    // 建会话可能慢（首次创建）：回来先重读最新分页，只合入新 session_id。
    // 别把创建前那份整份写回去——这期间用户关掉分页 / 改权限 / 换提示词会丢。
    // 建会话可能慢：排进写入队列，只把新 session_id 合进磁盘上的最新那份，别的字段不动。
    const merged = await mutate((list) => {
      const q = list.find((r) => r.id === p.id);
      if (!q) return false;
      q.session_id = id;
    });
    if (!merged) {
      ctx.logger.warn(`自我唤醒[${p.id}]：新建会话 ${id}，但分页已经不在了，不写回`);
    } else {
      ctx.logger.info(`自我唤醒[${p.id}]：新建专用会话 ${id}`);
    }
    return id;
  };

  const tick = async (
    profileId: string,
    opts: { force?: boolean; source?: string; id?: string } = {},
  ) => {
    const tag = `${opts.source ? ` source=${opts.source}` : ""}${opts.id ? ` id=${opts.id}` : ""}`;
    await reload();
    const p = findProfile(profileId);
    if (!p) {
      ctx.logger.warn(`自我唤醒：没有分页 ${profileId}${tag}`);
      recordHistory({ at: new Date().toISOString(), profile: profileId, source: opts.source || (opts.force ? "force" : "timer"), id: opts.id || "", ok: false, detail: "没有这个分页" });
      return false;
    }
    const who = opts.source || (opts.id ? "" : opts.force ? "force" : "timer");
    const rec = (ok: boolean, detail: string) =>
      recordHistory({ at: new Date().toISOString(), profile: p.id, source: who, id: opts.id || "", ok, detail });
    const m = metaOf(p.id);
    const now = Date.now();
    // 到点 / 次数用完：自己关掉。这是「自己收尾」，force 也越不过。
    if (p.until) {
      const t = Date.parse(p.until);
      if (Number.isFinite(t) && t <= now) {
        m.lastError = `到点（${p.until}）自动关`;
        await autoOff(p, `到点（${p.until}）`);
        rec(false, m.lastError);
        return false;
      }
    }
    if (p.max_total > 0 && p.fired_total >= p.max_total) {
      m.lastError = `已唤满 ${p.max_total} 次，自动关`;
      await autoOff(p, `已唤满 ${p.max_total} 次`);
      rec(false, m.lastError);
      return false;
    }
    // 关着就真不唤。只有明确点名（force）才越过开关。
    if (!p.enabled && !opts.force) {
      m.lastError = "关着";
      ctx.logger.info(`自我唤醒[${p.id}]：关着，跳过${tag}`);
      rec(false, "关着，跳过");
      return false;
    }
    const bucket = firedOf(p.id);
    const recent = bucket.filter((t) => now - t < 3600_000);
    fired.set(p.id, recent);
    // 限流对所有非 force 的请求生效——包括 Codex 那边 notify 触发的。
    // 以前 manual 一律绕过，结果一小时叫了 9 次、上限写的是 6。
    if (!opts.force && recent.length >= p.max_per_hour) {
      m.lastError = `这一小时已经 ${recent.length} 次，上限 ${p.max_per_hour}`;
      ctx.logger.warn(`自我唤醒[${p.id}]：跳过${tag} ${m.lastError}`);
      rec(false, m.lastError);
      return false;
    }
    ctx.logger.info(`自我唤醒[${p.id}]：收到请求${tag}`);
    const from = opts.source || (opts.id ? "" : "timer");
    const originNote = from ? `\n（来处：${from}${opts.id ? ` · id=${opts.id}` : ""}）` : "";
    const text = pickPrompt(p) + originNote;
    m.lastPrompt = text;
    m.lastAt = new Date().toISOString();
    // 先占额度再投递：投递要跑几十秒，中间来的第二次请求如果看不到这一笔，
    // 两次都能挤过去——之前的 9 次/上限 6 就是这么来的。
    recent.push(now);
    try {
      const sessionId = await resolveSession(p);
      await ctx.sessions.enqueue({
        text,
        ...(sessionId ? { sessionId } : {}),
        permission: p.permission,
        priority: -50,
        key: `self-wake:${p.id}`,
        ...(p.model ? { model: p.model } : {}),
        ...(p.persona ? { persona: p.persona } : {}),
        origin: { action: `self_wake:${p.id}` } as any,
      });
      m.lastError = "";
      // enqueue 期间可能有人改了这套分页（开关 / 权限 / 提示词 / 专用会话）：
      // 走写入队列，重读磁盘上最新那份，只把 fired_total 加一（或唤满时关掉）。
      let countedTotal = -1;
      let countedMax = 0;
      await mutate((list) => {
        const q = list.find((r) => r.id === p.id);
        if (!q) return false;
        q.fired_total = (q.fired_total || 0) + 1;
        countedTotal = q.fired_total;
        countedMax = q.max_total;
        if (q.max_total > 0 && q.fired_total >= q.max_total) q.enabled = false;
      });
      if (countedTotal < 0) {
        ctx.logger.warn(`自我唤醒[${p.id}]：投完了发现分页已经不在了，不记 fired_total`);
        rec(true, "已投一轮（分页已删，没记累计）");
        return true;
      }
      await arm();
      if (countedMax > 0 && countedTotal >= countedMax) {
        ctx.logger.info(`自我唤醒[${p.id}]：已唤满 ${countedMax} 次，自动关了`);
      }
      ctx.logger.info(`自我唤醒[${p.id}]：已投一轮${tag}（累计 ${countedTotal}${countedMax > 0 ? "/" + countedMax : ""}）`);
      rec(true, `已投一轮（累计 ${countedTotal}${countedMax > 0 ? "/" + countedMax : ""}）`);
      return true;
    } catch (error: any) {
      fired.set(p.id, firedOf(p.id).filter((t) => t !== now));
      m.lastError = error?.message ?? String(error);
      ctx.logger.warn(`自我唤醒[${p.id}]：投递失败${tag} ${m.lastError}`);
      rec(false, `投递失败：${m.lastError}`);
      return false;
    }
  };

  const arm = async () => {
    await reload();
    for (const t of timers.values()) clearInterval(t);
    timers.clear();
    for (const p of profiles) {
      if (!p.enabled) continue;
      const ms = Math.max(1, p.interval_minutes) * 60_000;
      timers.set(
        p.id,
        setInterval(
          () => void tick(p.id).catch((error: any) => ctx.logger.warn(`自我唤醒[${p.id}]：定时那轮出错 ${error?.message ?? String(error)}`)),
          ms,
        ),
      );
      ctx.logger.info(`自我唤醒[${p.id}]：每 ${p.interval_minutes} 分钟一次`);
    }
  };
  await arm();

  const statusOf = (p: Profile) => {
    const m = metaOf(p.id);
    const recent = firedOf(p.id).filter((t) => Date.now() - t < 3600_000);
    return {
      id: p.id,
      name: p.name,
      enabled: p.enabled,
      interval_minutes: p.interval_minutes,
      armed: timers.has(p.id),
      this_hour: recent.length,
      max_per_hour: p.max_per_hour,
      max_total: p.max_total,
      until: p.until,
      fired_total: p.fired_total,
      prompts: p.prompts.length,
      last_at: m.lastAt,
      last_prompt: m.lastPrompt.slice(0, 80),
      last_error: m.lastError,
      session_mode: p.session_mode,
      session_id: p.session_id,
      persona: p.persona,
    };
  };

  ctx.tools.register({
    name: "self_wake_status",
    description:
      "查看自我唤醒的状态：有哪些分页、各自开没开、多久一次、这一小时几次、上次什么时候、上次用的哪条内容。",
    schema: { type: "object", properties: {}, required: [] },
    danger: "safe",
    run: async () => {
      await reload();
      const list = profiles.map(statusOf);
      const head = list[0];
      return JSON.stringify({
        profiles: list,
        // 老字段留着：只挂一套的时候，看这几个就够。
        enabled: head?.enabled ?? false,
        interval_minutes: head?.interval_minutes ?? 0,
        armed: Boolean(head && timers.has(head.id)),
        this_hour: head?.this_hour ?? 0,
        max_per_hour: head?.max_per_hour ?? 0,
        prompts: head?.prompts ?? 0,
        last_at: head?.last_at ?? "",
        last_prompt: head?.last_prompt ?? "",
        last_error: head?.last_error ?? "",
        session_mode: head?.session_mode ?? "",
        session_id: head?.session_id ?? "",
        persona: head?.persona ?? "",
        last_results: {
          skipped_by_cap: /上限/.test(head?.last_error ?? ""),
          disabled: head?.last_error === "关着",
        },
      });
    },
  });

  ctx.tools.register({
    name: "self_wake_now",
    description: "立刻唤自己一轮，不用等到点。用来试效果。不填 profile 就唤第一个分页。",
    schema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "分页 id；留空用第一个" },
      },
      required: [],
    },
    danger: "ask",
    run: async (args: any, session?: any) => {
      // 群聊渠道不能唤：模型在群里自己调这个工具，会把自我唤醒绕过去（2026-12-18 群聊那轮发生过）。
      const channel = String(session?.channel ?? "");
      if (/^qq-group/.test(channel)) return `群聊渠道（${channel}）不能唤自我唤醒。`;
      await reload();
      const wanted = String(args?.profile ?? "").trim();
      const p = wanted ? findProfile(wanted) : firstProfile();
      if (!p) return wanted ? `没有这个分页：${wanted}` : "还没配分页";
      // 开关关着就不唤。工具里的 force 不再越过 enabled——要试就先去设置页打开。
      if (!p.enabled) return `自我唤醒「${p.name}」是关着的，先到设置页把它打开再唤。`;
      const ok = await tick(p.id, { force: true });
      const m = metaOf(p.id);
      return ok ? `已投一轮（${p.id}）` : `投递失败：${m.lastError || "未知"}`;
    },
  });

  ctx.tools.register({
    name: "self_wake_off",
    description: "把自我唤醒关掉（某个分页或全部分页）。定时醒来干完活了自己收尾用；只关开关，不发消息、不做别的。",
    schema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "分页 id；留空 = 全部分页都关" },
      },
      required: [],
    },
    danger: "safe",
    run: async (args: any) => {
      await reload();
      const wanted = String(args?.profile ?? "").trim();
      const targets = wanted ? profiles.filter((q) => q.id === wanted) : profiles;
      if (!targets.length) return wanted ? `没有这个分页：${wanted}` : "还没配分页";
      const off = targets.filter((q) => q.enabled);
      if (off.length) {
        const offIds = off.map((o) => o.id);
        await mutate((list) => {
          for (const q of list) if (offIds.includes(q.id)) q.enabled = false;
        });
        await arm();
        ctx.logger.info(`自我唤醒：自己关了 ${off.map((q) => q.id).join("、")}`);
      }
      return off.length
        ? `已关掉：${off.map((q) => `${q.name}（${q.id}）`).join("、")}`
        : wanted ? `「${targets[0].name}」本来就是关着的` : "所有分页本来都是关着的";
    },
  });

  ctx.web.api("/plugins/selfcare/wake/save", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.trim() ? JSON.parse(raw) : {};
      // 合并放进写入队列里做：轮到这一笔时先重读磁盘上的最新配置再打补丁，
      // 不拿此刻内存里的旧快照当底子（#190）。
      let missing = "";
      await mutate((list) => {
        if (Array.isArray(body?.profiles)) {
          // 整份替换
          const next = normalize({ profiles: body.profiles });
          list.length = 0;
          list.push(...next);
        } else {
          // 改其中一套：{ profileId, patch }；老写法（顶层字段）算改第一套
          const patch = body?.patch && typeof body.patch === "object" ? body.patch : body;
          const targetId = String(body?.profileId ?? body?.id ?? "").trim();
          const idx = targetId ? list.findIndex((p) => p.id === targetId) : 0;
          if (idx < 0) {
            missing = targetId;
            return false;
          }
          const merged = { ...list[idx] };
          for (const key of LEGACY_KEYS) {
            if (key in patch) (merged as any)[key] = (patch as any)[key];
          }
          if ("name" in patch) merged.name = String(patch.name ?? "").trim() || merged.name;
          list[idx] = merged;
        }
        // 合并完过一遍 normalize，跟以前一样把不合法的字段挡掉
        const done = normalize({ profiles: list.map((p) => ({ ...p })) });
        list.length = 0;
        list.push(...done);
      });
      if (missing) return reply(404, { ok: false, error: `没有这个分页：${missing}` });
      await arm();
      const next = profiles;
      return reply(200, {
        ok: true,
        armed: next.filter((p) => timers.has(p.id)).map((p) => p.id),
        profiles: next.map((p) => ({ id: p.id, name: p.name, enabled: p.enabled, interval_minutes: p.interval_minutes, prompts: p.prompts.length })),
      });
    } catch (error: any) {
      return reply(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  const readAll = (req: any) =>
    new Promise<string>((resolve) => {
      let s = "";
      req.on("data", (c: any) => { s += String(c); });
      req.on("end", () => resolve(s));
      req.on("error", () => resolve(""));
    });

  ctx.web.api("/plugins/selfcare/wake/fire", async (req: any, res: any) => {
    let source = "";
    let id = "";
    let profile = "";
    let force = false;
    try {
      const q = new URL(String(req.url ?? ""), "http://localhost").searchParams;
      source = q.get("source") ?? "";
      id = q.get("id") ?? "";
      profile = q.get("profile") ?? "";
      force = q.get("force") === "1" || q.get("force") === "true";
      const raw = await readAll(req);
      if (raw) {
        const j = JSON.parse(raw);
        source = String(j?.source ?? source);
        id = String(j?.id ?? id);
        profile = String(j?.profile ?? profile);
        if (j?.force === true) force = true;
      }
    } catch {
      /* 请求体不是 JSON 就只按查询串算 */
    }
    await reload();
    const target = (profile ? findProfile(profile) : firstProfile())?.id ?? "";
    // enqueue 会等到整轮跑完（含模型调用）才返回，几十秒到几分钟。
    // 以前在这里 await，调用方（Codex 的 notify 脚本）10 秒就超时，
    // 于是"没投出去"和"投出去了还在跑"长得一模一样。先回 202，后台跑。
    res.writeHead(202, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, accepted: true, source, id, profile: target, force }));
    if (!target) {
      ctx.logger.warn(`自我唤醒：fire 找不到分页 ${profile}`);
      return;
    }
    void tick(target, { force, source, id }).catch((error: any) => {
      ctx.logger.warn(`自我唤醒：后台执行出错 profile=${target} source=${source} id=${id} ${error?.message ?? String(error)}`);
    });
  });

  // 只读：给页面一份会话清单。ctx.web.api 只注册 POST，GET 必须走 page。
  // 不传 entry，所以它不会出现在插件的页面列表里。
  ctx.web.page("/plugins/selfcare/wake/sessions", async (_req: any, res: any) => {
    let personas: any[] = [];
    try {
      personas = (ctx as any).personas?.list?.() ?? [];
    } catch {
      personas = [];
    }
    try {
      const list = await ctx.sessions.list();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        ok: true,
        items: list.map((s: any) => ({ id: String(s.id), name: s.name ?? "", persona: s.persona ?? "" })),
        personas: personas.map((p: any) => ({ id: String(p.id), name: p.name ?? "", model: p.model ?? null })),
      }));
    } catch (error: any) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
    }
  });

  ctx.web.page(
    "/plugins/selfcare/wake/",
    async (_req: any, res: any) => {
      await reload();
      const view = profiles.map((p) => ({ ...statusOf(p), permission: p.permission, prompts: p.prompts }));
      const data = JSON.stringify(view).replace(/</g, "\\u003c");
      const esc = (s: unknown) =>
        String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
      const chips = profiles.length
        ? profiles.map((p) => `<span>${esc(p.name)} <b>${p.enabled ? "开" : "关"}</b></span>`).join("")
        : "<span>还没有分页</span>";
      const fmtTime = (iso: string) => {
        const d = new Date(String(iso ?? ""));
        if (Number.isNaN(d.getTime())) return String(iso ?? "");
        const z = (n: number) => (n < 10 ? `0${n}` : String(n));
        return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
      };
      const histRows = loadHistory()
        .slice(-12)
        .reverse()
        .map(
          (r) =>
            `<tr><td class="sc-time">${esc(fmtTime(r.at))}</td><td class="sc-nw"><code>${esc(r.profile)}</code></td>` +
            `<td class="sc-nw">${esc(r.source || "timer")}${r.id ? ` <span class="sc-dimtxt">id=${esc(r.id)}</span>` : ""}</td>` +
            `<td>${r.ok ? '<span class="sc-st sc-st-done">成</span>' : '<span class="sc-st sc-st-stopped">没成</span>'}</td>` +
            `<td class="sc-task">${esc(r.detail)}</td></tr>`,
        )
        .join("");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>自我唤醒</title>
<link rel="stylesheet" href="/ui/styles.css">
<style>
body{font:14px/1.6 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--text);margin:0}
.sc-wrap{padding:22px clamp(14px,2.2vw,30px);width:100%;max-width:none;margin:0 auto;box-sizing:border-box}
.sc-lead{margin:0 0 16px;color:var(--muted);font-size:13px}
.sc-lead b{color:var(--text);font-weight:600}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);margin:0 0 16px;overflow:hidden}
.panel-header{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.panel-header h2{margin:0;font-size:14px;font-weight:600}
.panel-body{padding:14px 18px}
.sc-sum{font-size:12px;color:var(--muted);display:flex;gap:14px;flex-wrap:wrap}
.sc-sum b{color:var(--text);font-weight:600}
.sc-block{margin:0 0 18px}
.sc-block:last-child{margin-bottom:0}
.sc-block-h{display:flex;align-items:baseline;gap:8px;font-size:13px;font-weight:600;margin-bottom:2px}
.sc-cur{color:var(--accent);font-weight:600}
.sc-lbl{display:block;font-size:13px;font-weight:600;margin:0 0 4px}
.sc-select{width:100%;max-width:520px;display:block}
.sc-text{width:100%;max-width:520px;display:block}
.sc-range{width:100%;max-width:520px;accent-color:var(--accent);height:24px;cursor:pointer;display:block}
.sc-ticks{display:flex;justify-content:space-between;max-width:520px;font-size:12px;color:var(--muted)}
.sc-ticks .on{color:var(--accent);font-weight:600}
.sc-desc{margin:4px 0 0;font-size:12.5px;color:var(--muted);line-height:1.6;max-width:640px;min-height:2.6em}
.sc-desc code{background:var(--accent-soft);color:var(--accent);padding:1px 5px;border-radius:5px;font-size:12px}
.sc-hint{color:var(--muted);font-size:12px;margin:4px 0 0}
.sc-own{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:14px;align-items:start}
.sc-own select{width:100%}
.opts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:10px;margin:0 0 16px}
.optcard{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);cursor:pointer;min-width:0}
.optcard input{margin-top:3px;accent-color:var(--accent);flex:none}
.optcard b{display:block;font-size:13.5px;font-weight:600;color:var(--text)}
.optcard small{display:block;font-size:12.5px;color:var(--muted);line-height:1.55;margin-top:3px;word-break:break-word}
.optcard:has(input:checked){border-color:var(--accent);background:var(--accent-soft)}
#prompts{width:100%;min-height:150px;line-height:1.6;resize:vertical;box-sizing:border-box}
.sc-actions{margin-top:14px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
#msg{font-size:13px;color:var(--green)}
.sc-err{color:#dc2626}
.sc-table{width:100%;border-collapse:collapse;font-size:13px}
.sc-table th{text-align:left;font-weight:600;color:var(--muted);font-size:12px;padding:0 16px 8px 0;border-bottom:1px solid var(--line);white-space:nowrap}
.sc-table td{padding:11px 16px 11px 0;border-bottom:1px solid var(--line);vertical-align:top}
.sc-table tr:last-child td{border-bottom:none}
.sc-table code{font-size:12px;color:var(--muted)}
.sc-table td.sc-nw,.sc-table td.sc-id{white-space:nowrap}
.sc-table th:last-child,.sc-table td:last-child{padding-right:0}
.sc-time{color:var(--muted);font-size:12px;white-space:nowrap}
.sc-task{word-break:break-word;white-space:normal;width:100%;min-width:280px}
.sc-st{font-size:12px;padding:2px 8px;border-radius:999px;background:var(--accent-soft);color:var(--accent);white-space:nowrap}
.sc-st-done{background:rgba(45,157,120,.12);color:var(--green)}
.sc-st-stopped{background:rgba(129,134,150,.14);color:var(--muted)}
.sc-empty{color:var(--muted);font-size:13px;padding:2px 0;margin:0}
.sc-dimtxt{color:var(--muted);font-size:12px}
.sc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:0 28px;align-items:start}
.sc-grid>*{min-width:0}
.sc-grid>.opts,.sc-grid>.sc-actions,.sc-grid>.sc-own{grid-column:1/-1}
.sc-tbl{overflow-x:auto;max-width:100%}
@media (max-width:640px){.sc-wrap{padding:14px}.opts{grid-template-columns:1fr}.sc-own{grid-template-columns:1fr}.sc-table{display:block;overflow-x:auto}}
</style></head>
<body><div class="sc-wrap">
<p class="sc-lead">一套配置就是一个分页，各有自己的定时器、间隔、上限和内容。<b>你的话永远排在前面</b>——醒来那一轮要是撞上你在说话，先答你。</p>
<p class="sc-lead">叫醒的路子不固定：定时只是其中一种。任何东西往 <b>/plugins/selfcare/wake/fire</b> 发一个 POST 都能叫醒这一轮（带 profile 就指定哪个分页），不限于无头 codex——别家 agent、脚本、手敲的都一样。</p>

<section class="panel"><div class="panel-header"><h2>分页</h2><div class="sc-sum">${chips}</div></div><div class="panel-body">
<select id="pick" class="sc-select" aria-label="选一个分页"></select>
<p class="sc-desc" id="pickHint">—</p>
</div></section>

<section class="panel"><div class="panel-header"><h2>开关与节奏</h2></div><div class="panel-body">
<div class="sc-grid">
<div class="sc-block">
  <label class="sc-lbl" for="name">分页名</label>
  <input type="text" id="name" class="sc-text" spellcheck="false">
  <p class="sc-desc">只给自己看的名——选分页、看日志的时候认得出来。</p>
</div>

<div class="opts">
  <label class="optcard"><input type="checkbox" id="enabled"><div><b>开着</b><small>开着才按下面的间隔自己醒来；关着只是存着这套配置，不会自己跑。</small></div></label>
</div>

<div class="sc-block">
  <div class="sc-block-h">间隔 <span class="sc-cur" id="interval_val">30</span> 分钟</div>
  <input class="sc-range" type="range" id="interval" min="0" max="0" step="1" value="0" aria-label="间隔">
  <div class="sc-ticks" id="interval_ticks"><span>1 分钟</span><span>1 天（1440 分）</span></div>
  <p class="sc-desc">上一次醒完之后开始计时，到点自己醒。醒着的那一轮不会叠加再醒一次。</p>
</div>

<div class="sc-block">
  <div class="sc-block-h">一小时上限 <span class="sc-cur" id="max_val">12</span> 次</div>
  <input class="sc-range" type="range" id="max" min="1" max="60" step="1" value="12" aria-label="一小时上限">
  <p class="sc-desc">这一小时里最多自己醒几次，到顶就跳过这一次（写在「上次结果」里）。手动点「现在唤一次」带 force，不受这条限制。</p>
</div>

<div class="sc-block">
  <div class="sc-block-h">一共最多醒 <span class="sc-cur" id="total_val">不限</span></div>
  <input class="sc-range" type="range" id="total" min="0" max="0" step="1" value="0" aria-label="一共最多醒几次">
  <div class="sc-ticks"><span>不限</span><span>100 次</span></div>
  <p class="sc-desc">从打开算起，一共最多醒这么多次；到数就自己关掉，不再醒（force 也越不过）。0 = 不限。</p>
</div>

<div class="sc-block">
  <label class="sc-lbl" for="until">到点自动关</label>
  <input type="datetime-local" id="until" class="sc-text">
  <p class="sc-desc">到这个时候自己关掉，不再醒（force 也越不过）。留空 = 不定时。</p>
</div>

<div class="sc-block">
  <div class="sc-block-h">权限 <span class="sc-cur" id="perm_name">全权</span></div>
  <input class="sc-range" type="range" id="perm" min="0" max="2" step="1" value="2" aria-label="权限">
  <div class="sc-ticks" id="perm_ticks"><span>关</span><span>询问</span><span>全权</span></div>
  <p class="sc-desc" id="perm_desc"></p>
</div>
</div>
</div></section>

<section class="panel"><div class="panel-header"><h2>落在哪条会话</h2></div><div class="panel-body">

<div class="sc-block">
  <div class="sc-block-h">模式 <span class="sc-cur" id="smode_name">自建专用会话</span></div>
  <input class="sc-range" type="range" id="smode" min="0" max="1" step="1" value="0" aria-label="落在哪条会话">
  <div class="sc-ticks" id="smode_ticks"><span>自建专用会话</span><span>跟随当前会话</span></div>
  <p class="sc-desc" id="smode_desc"></p>
</div>

<div class="sc-own">
  <div>
    <label class="sc-lbl" for="sess">专用会话</label>
    <select id="sess"><option value="">（下次唤醒时自动建一条）</option></select>
    <p class="sc-hint" id="sessHint"></p>
    <button class="btn small" id="rebuild" type="button" style="margin-top:8px">换一条新会话</button>
  </div>
  <div>
    <label class="sc-lbl" for="persona">人格</label>
    <select id="persona"><option value="">（跟随宿主当前人格）</option></select>
    <p class="sc-hint" id="personaHint"></p>
  </div>
</div>

</div></section>

<section class="panel"><div class="panel-header"><h2>唤醒内容</h2></div><div class="panel-body">
<textarea id="prompts" spellcheck="false" aria-label="唤醒内容"></textarea>
<p class="sc-desc">一行一条，每次随机抽一条。留空就用内置的那条。</p>
</div></section>

<div class="sc-actions"><button class="btn primary" id="save">保存</button><button class="btn" id="fire">现在唤一次（本页）</button><button class="btn" id="resetcnt">次数清零</button><span id="msg"></span></div>

<section class="panel"><div class="panel-header"><h2>唤醒留痕</h2><span class="sc-dimtxt">最近 12 条</span></div><div class="panel-body">
<div class="sc-tbl"><table class="sc-table"><thead><tr><th>时间</th><th>分页</th><th>来处</th><th>成没成</th><th>说明</th></tr></thead><tbody>${histRows || '<tr><td colspan="5" class="sc-empty">还没醒过。到点、被叫、或点「现在唤一次」，都会记一条在这儿。</td></tr>'}</tbody></table></div>
</div></section>
</div>
<script>
(function(){
var DATA=${data};
function $(id){ return document.getElementById(id); }
var msgEl=$("msg");
function msg(t,c){ msgEl.className=c||""; msgEl.textContent=t; setTimeout(function(){ if(msgEl.textContent===t) msgEl.textContent=""; },3000); }
var PERM=["off","ask","full"], PERM_NAME={off:"关",ask:"询问",full:"全权"};
var PERM_DESC={
  off:"醒来那一轮里所有工具都被拒——只能说话、想事，不读文件也不落盘。想让它只「想一想、说说」的时候用。",
  ask:"安全工具（读文件、查资料）直接放行；要写、要执行、要发的会停下来等人点头。自己定时醒来的那一轮等不到人，这类事基本做不了。",
  full:"跟你在场时一样：工具都能调，写、执行都行。自己定时醒来看书、查资料、推升级用这一档（默认）。"
};
var SM=["own","current"], SM_NAME={own:"自建专用会话",current:"跟随当前会话"};
var SM_DESC={
  own:"插件自己建一条专用会话，醒来的输入输出只落在那儿，主会话不受影响。长期自己跑的（看书、查资料）用这一档。",
  current:"跟着宿主当前选中的那条：醒来会读到那条的历史，输出也记进那条。你在这条里看得到，但那一轮会读走它的上下文。"
};
var IVS=[1,2,3,5,10,15,30,45,60,90,120,180,240,360,720,1440];
var TOTALS=[0,1,2,3,5,8,10,15,20,30,50,100];
var cur=DATA.length?DATA[0].id:"";
var pick=$("pick");
DATA.forEach(function(p){ var o=document.createElement("option"); o.value=p.id; o.textContent=p.name+(p.enabled?" · 开":" · 关")+" · 每"+p.interval_minutes+"分"; pick.appendChild(o); });
if(cur) pick.value=cur;

function paintTicks(box,i){ var c=box.children; for(var k=0;k<c.length;k++) c[k].className=(k===i?"on":""); }
function ivIdx(v){ var i=IVS.indexOf(v); if(i<0){ IVS.push(v); IVS.sort(function(a,b){return a-b;}); i=IVS.indexOf(v); } return i; }
function paintIv(){ $("interval_val").textContent=IVS[Number($("interval").value)||0]; }
function paintMax(){ $("max_val").textContent=$("max").value; }
function paintTotal(){ var v=TOTALS[Number($("total").value)||0]; $("total_val").textContent=(v===0?"不限":v+" 次"); }
function paintPerm(){ var i=Number($("perm").value)||0; $("perm_name").textContent=PERM_NAME[PERM[i]]; $("perm_desc").textContent=PERM_DESC[PERM[i]]; paintTicks($("perm_ticks"),i); }
var sessNote="";
function paintSmode(){
  var i=Number($("smode").value)||0;
  $("smode_name").textContent=SM_NAME[SM[i]];
  $("smode_desc").textContent=SM_DESC[SM[i]];
  paintTicks($("smode_ticks"),i);
  var isCur=(SM[i]==="current");
  $("sess").disabled=isCur;
  $("rebuild").disabled=isCur;
  $("sessHint").textContent=isCur?"此模式下不生效，唤醒会跟着宿主当前选中的那条":sessNote;
}
function applySelects(p){
  var sel=$("sess");
  sel.value=p.session_id||"";
  var found=Array.prototype.some.call(sel.options,function(o){ return o.value===(p.session_id||""); });
  sessNote=(p.session_id&&!found)?"原来的会话已经不在了，下次唤醒会新建一条":"";
  paintSmode();
  var psel=$("persona");
  psel.value=p.persona||"";
  var pfound=Array.prototype.some.call(psel.options,function(o){ return o.value===(p.persona||""); });
  $("personaHint").textContent=(p.persona&&!pfound)?"原来的人格列不出来了，唤醒会跟随当前人格":"";
}
function fill(id){
  var p=null; for(var i=0;i<DATA.length;i++){ if(DATA[i].id===id){ p=DATA[i]; break; } }
  if(!p) return;
  cur=p.id;
  $("name").value=p.name||"";
  $("enabled").checked=!!p.enabled;
  var iv=$("interval");
  var idx=ivIdx(p.interval_minutes);
  iv.max=IVS.length-1;
  iv.value=idx;
  paintIv();
  var tt=TOTALS.indexOf(Number(p.max_total)||0);
  if(tt<0){ TOTALS.push(Number(p.max_total)||0); TOTALS.sort(function(a,b){return a-b;}); tt=TOTALS.indexOf(Number(p.max_total)||0); }
  $("total").max=TOTALS.length-1;
  $("total").value=tt;
  paintTotal();
  $("until").value=p.until||"";
  var mx=Math.max(1,Number(p.max_per_hour)||1);
  var mEl=$("max");
  if(mx>Number(mEl.max)) mEl.max=mx;
  mEl.value=mx;
  paintMax();
  $("perm").value=String(Math.max(0,PERM.indexOf(p.permission)));
  paintPerm();
  $("smode").value=(p.session_mode==="current")?"1":"0";
  $("prompts").value=(p.prompts||[]).join("\\n");
  applySelects(p);
  function fmtAt(s){ if(!s) return ""; var d=new Date(s); if(isNaN(d.getTime())) return s; function z(n){return (n<10?"0":"")+n;} return d.getFullYear()+"-"+z(d.getMonth()+1)+"-"+z(d.getDate())+" "+z(d.getHours())+":"+z(d.getMinutes())+":"+z(d.getSeconds()); }
  $("pickHint").textContent="这一套这小时已投 "+p.this_hour+" 轮 · 累计投了 "+(p.fired_total||0)+(p.max_total>0?"/"+p.max_total:"")+" 轮"+(p.until?" · 到点关 "+fmtAt(p.until):"")+" · 定时器 "+(p.armed?"已挂":"未挂")+(p.last_at?" · 上次 "+fmtAt(p.last_at):"")+(p.last_error?" · 上次结果 "+p.last_error:"");
}
pick.onchange=function(){ fill(pick.value); };
$("interval").oninput=paintIv;
$("max").oninput=paintMax;
$("total").oninput=paintTotal;
$("perm").oninput=paintPerm;
$("smode").oninput=paintSmode;
if(cur) fill(cur);

(async function(){
  try{
    var r=await fetch("/plugins/selfcare/wake/sessions",{cache:"no-store"});
    var j=await r.json();
    if(!j.ok){ $("sessHint").textContent="列会话失败："+(j.error||"未知"); return; }
    var sel=$("sess");
    for(var i=0;i<(j.items||[]).length;i++){ var s=j.items[i]; var o=document.createElement("option"); o.value=s.id; o.textContent=(s.name||"(无名)")+" · "+s.id.slice(0,8); sel.appendChild(o); }
    var psel=$("persona");
    for(var k=0;k<(j.personas||[]).length;k++){ var pe=j.personas[k]; var o2=document.createElement("option"); o2.value=pe.id; o2.textContent=(pe.name||pe.id)+(pe.model?" · "+pe.model:""); psel.appendChild(o2); }
    var p=null; for(var m=0;m<DATA.length;m++){ if(DATA[m].id===cur){ p=DATA[m]; break; } }
    if(p) applySelects(p);
  }catch(e){ $("sessHint").textContent="列会话失败："+e; }
})();

$("save").onclick=async function(){
  var prompts=$("prompts").value.split("\\n").map(function(s){ return s.trim(); }).filter(Boolean);
  var patch={name:$("name").value, enabled:$("enabled").checked, interval_minutes:Number(IVS[Number($("interval").value)||0]), max_per_hour:Number($("max").value), max_total:Number(TOTALS[Number($("total").value)||0]), until:$("until").value, permission:PERM[Number($("perm").value)||0], session_mode:SM[Number($("smode").value)||0], session_id:$("sess").value, persona:$("persona").value, prompts:prompts};
  $("save").disabled=true;
  try{
    var r=await fetch("/plugins/selfcare/wake/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({profileId:cur,patch:patch})});
    var j=await r.json();
    if(j.ok){ msg("已保存 · 挂着的："+((j.armed||[]).join(", ")||"无")); setTimeout(function(){ location.reload(); },700); }
    else msg("保存失败："+(j.error||"未知"),"sc-err");
  }catch(e){ msg("保存失败："+e,"sc-err"); }
  finally{ $("save").disabled=false; }
};
$("fire").onclick=async function(){
  $("fire").disabled=true;
  try{
    var r=await fetch("/plugins/selfcare/wake/fire",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({force:true,profile:cur})});
    var j=await r.json();
    if(j.ok) msg("已投一轮 · 后台跑"); else msg("投递失败："+(j.error||"未知"),"sc-err");
  }catch(e){ msg("投递失败："+e,"sc-err"); }
  finally{ $("fire").disabled=false; }
};
$("resetcnt").onclick=async function(){
  $("resetcnt").disabled=true;
  try{
    var r=await fetch("/plugins/selfcare/wake/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({profileId:cur,patch:{fired_total:0}})});
    var j=await r.json();
    if(j.ok) msg("累计次数已清零"); else msg("失败："+(j.error||"未知"),"sc-err");
  }catch(e){ msg("失败："+e,"sc-err"); }
  finally{ $("resetcnt").disabled=false; }
};
$("rebuild").onclick=async function(){
  $("rebuild").disabled=true;
  try{
    var r=await fetch("/plugins/selfcare/wake/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({profileId:cur,patch:{session_id:""}})});
    var j=await r.json();
    if(j.ok) msg("已清掉，下次唤醒时新建一条"); else msg("失败："+(j.error||"未知"),"sc-err");
  }catch(e){ msg("失败："+e,"sc-err"); }
  finally{ $("rebuild").disabled=false; }
};
})();
</script>
</div></body></html>`);
    },
    { title: "自我唤醒", settings: true, navigation: true },
  );
}
