// The tools Milo can actually reach for.
//
// Everything here runs server-side against the signed-in user's own rows. The
// model only ever chooses a name and arguments — it never touches the database
// directly, so every action is scoped by `user.id` exactly like an API route
// would be. Nothing destructive happens without the user asking for it in the
// conversation, and publishing still flips the same `published` flag the UI does.

import { adminClient, getToken, saveToken } from "@/lib/tokens";
import { PROVIDERS, getProvider, isConfigured } from "@/lib/integrations";
import { buildSiteWithAgents, slugify } from "@/lib/agents";
import { executeTask } from "@/lib/tasks";
import { getCapability } from "@/lib/capabilities";
import { publishTo } from "@/lib/social";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolDef } from "@/lib/nvidia";
import { LEAD_INBOX_TOOLS } from "@/lib/milo/lead-tools";

/** Short, URL-safe, collision-resistant. Used only as a last resort. */
function randomSuffix() {
  return Math.random().toString(36).slice(2, 8);
}

export type ToolCtx = {
  userId: string;
  /** request origin, so links Milo hands out are absolute */
  origin: string;
  supabase: SupabaseClient;
};

/** One line of visible work, echoed to the UI as it happens. */
export type WorkEvent = { label: string; detail?: string };

export type ToolResult = {
  /** what the model is told happened */
  ok: boolean;
  /** short human summary, shown as the step label */
  summary: string;
  /** optional link to surface as a chip in the chat */
  link?: { label: string; href: string };
  /** extra data the model needs to continue */
  data?: unknown;
  /** a screenshot-ready artifact, e.g. a built page */
  artifact?: { kind: "site"; html: string; title: string };
};

type Tool = {
  def: ToolDef;
  run: (args: any, ctx: ToolCtx, emit: (e: WorkEvent) => void) => Promise<ToolResult>;
};

/** Providers that accept a token the user already holds, verified live. */
const PASTED_TOKEN_PROVIDERS = new Set([
  "x", "linkedin", "facebook", "instagram", "tiktok", "slack", "gmail",
]);

/**
 * Which connect route is honest for a provider.
 *
 * "oauth"        — client ID/secret are on this deployment, the platform's own
 *                  consent screen works end to end.
 * "paste"        — no app credentials, but the platform verifies a token you
 *                  already hold, so the connection becomes real.
 * "demo"         — neither is possible, so Milo offers a clearly-labelled demo
 *                  consent instead of a link that would dead-end.
 */
function connectMode(slug: string): "oauth" | "paste" | "demo" {
  const p = getProvider(slug);
  if (p && isConfigured(p)) return "oauth";
  if (PASTED_TOKEN_PROVIDERS.has(slug)) return "paste";
  return "demo";
}

const slugList = PROVIDERS.map((p) => p.slug);

async function connectedSlugs(ctx: ToolCtx): Promise<Map<string, { mode?: string; account?: string }>> {
  const admin = adminClient();
  const [{ data: rows }, { data: tokens }] = await Promise.all([
    admin.from("integrations").select("slug,status,mode").eq("user_id", ctx.userId),
    admin.from("integration_tokens").select("slug,account_label").eq("user_id", ctx.userId),
  ]);
  const map = new Map<string, { mode?: string; account?: string }>();
  for (const r of rows ?? []) {
    if (r.status === "connected") map.set(r.slug, { mode: r.mode ?? "oauth" });
  }
  for (const t of tokens ?? []) {
    map.set(t.slug, { ...(map.get(t.slug) ?? {}), mode: "verified", account: t.account_label ?? undefined });
  }
  return map;
}

export const TOOLS: Tool[] = [
  /* ------------------------------------------------------------------ */
  /* Connections                                                         */
  /* ------------------------------------------------------------------ */
  {
    def: {
      type: "function",
      function: {
        name: "list_connections",
        description:
          "List the user's tools/channels and whether each is connected. Use before connecting or posting to know what is already set up.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    async run(_args, ctx, emit) {
      emit({ label: "Checking your connections" });
      const connected = await connectedSlugs(ctx);
      const list = PROVIDERS.map((p) => ({
        slug: p.slug,
        name: p.name,
        category: p.category,
        connected: connected.has(p.slug),
        account: connected.get(p.slug)?.account ?? null,
        connect_mode: connectMode(p.slug),
        can_post: p.canPost ?? null,
      }));
      const live = list.filter((p) => p.connected);
      return {
        ok: true,
        summary: `${live.length} of ${list.length} connected`,
        data: { connected_count: live.length, providers: list },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "connect_tool",
        description:
          "Give the user a link to connect one of their tools to Foundly (Gmail, Slack, X, LinkedIn, Instagram, Sheets, Calendar, Notion…). This is how you 'connect' anything — always call this rather than describing steps yourself.",
        parameters: {
          type: "object",
          properties: {
            slug: {
              type: "string",
              description: `Provider slug. One of: ${slugList.join(", ")}`,
            },
            reason: {
              type: "string",
              description: "One short sentence on what connecting it unlocks, in your voice.",
            },
          },
          required: ["slug"],
        },
      },
    },
    async run(args, ctx, emit) {
      const slug = String(args.slug ?? "").trim().toLowerCase();
      const provider = getProvider(slug);
      if (!provider) {
        return {
          ok: false,
          summary: `No such tool: ${slug}`,
          data: { available: slugList },
        };
      }
      emit({ label: `Preparing the ${provider.name} link` });

      const already = await connectedSlugs(ctx);
      if (already.has(slug)) {
        const acct = already.get(slug)?.account;
        return {
          ok: true,
          summary: `${provider.name} is already connected${acct ? ` as ${acct}` : ""}`,
          link: { label: `${provider.name} · connected`, href: `${ctx.origin}/workspace/integrations` },
          data: { already_connected: true },
        };
      }

      const mode = connectMode(slug);
      const href =
        mode === "oauth"
          ? `${ctx.origin}/api/integrations/start?slug=${slug}`
          : `${ctx.origin}/connect/${slug}`;

      // NOT connected yet — this only produced a link. Saying otherwise makes
      // the model tell the user their account is linked when nothing is.
      return {
        ok: true,
        summary: `${provider.name}: link ready, not connected until they finish it`,
        link: { label: `Connect ${provider.name}`, href },
        data: {
          connected: false,
          awaiting_user: true,
          mode,
          say_this:
            `Give them the ${provider.name} link and say the connection completes when they open it — ` +
            `never say the account is already connected.`,
          note:
            mode === "paste"
              ? "The platform verifies a token you already hold before it is saved."
              : mode === "demo"
              ? "This deployment has no app credentials for this provider, so this is a demo consent screen that cannot access a real account."
              : "The platform's own consent screen.",
        },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "disconnect_tool",
        description: "Disconnect a tool the user no longer wants Foundly to have access to.",
        parameters: {
          type: "object",
          properties: { slug: { type: "string", description: "Provider slug to disconnect" } },
          required: ["slug"],
        },
      },
    },
    async run(args, ctx, emit) {
      const slug = String(args.slug ?? "").trim().toLowerCase();
      const provider = getProvider(slug);
      if (!provider) return { ok: false, summary: `No such tool: ${slug}` };
      emit({ label: `Disconnecting ${provider.name}` });
      const admin = adminClient();
      await admin.from("integration_tokens").delete().eq("user_id", ctx.userId).eq("slug", slug);
      await ctx.supabase.from("integrations").delete().eq("user_id", ctx.userId).eq("slug", slug);
      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId, message: `Milo disconnected ${provider.name}`,
      });
      return { ok: true, summary: `${provider.name} disconnected` };
    },
  },

  /* ------------------------------------------------------------------ */
  /* Building and publishing                                             */
  /* ------------------------------------------------------------------ */
  {
    def: {
      type: "function",
      function: {
        name: "build_site",
        description:
          "Build the user's website with the agent team. Use whenever they ask for a site, landing page or page for their business.",
        parameters: {
          type: "object",
          properties: {
            business_name: { type: "string", description: "The business name" },
            idea: { type: "string", description: "What the business does, in the user's words" },
            audience: { type: "string", description: "Who it is for, if known" },
            vibe: { type: "string", description: "Tone/aesthetic, if known" },
          },
          required: ["business_name", "idea"],
        },
      },
    },
    async run(args, ctx, emit) {
      const name = String(args.business_name ?? "").trim() || "Your Business";
      const idea = String(args.idea ?? "").trim();
      if (!idea) return { ok: false, summary: "I need to know what the business does first." };

      const brief = {
        businessName: name,
        idea,
        audience: args.audience ? String(args.audience) : undefined,
        vibe: args.vibe ? String(args.vibe) : undefined,
      };

      emit({ label: "Strategist", detail: "planning the page and the copy" });

      // Deliberately the deterministic team, not the live planner.
      //
      // The live planner runs on the slow reasoning model: measured 55-180s for
      // one call. Inside a conversation that is the wrong trade — the user is
      // watching a work log tick, and the built-in team already produces pages
      // that score 100/100. The Build screen keeps the live planner for when
      // someone wants the model's own copy. Speed is the feature here.
      emit({ label: "Builder", detail: "writing copy and assembling the page" });
      const b = buildSiteWithAgents(brief);
      const built = {
        html: b.html, steps: b.steps, score: b.score,
        title: b.title, description: b.description, guardrails: b.guardrails,
      };
      const engine: "builtin" = "builtin";
      const fallbackReason =
        "Built by the deterministic team so it lands in seconds; run a build from Build if you want the live planner's copy.";

      emit({ label: "Reviewer", detail: `scored ${built.score}/100` });

      // Save it as a draft, exactly like the Build screen's first stage, so the
      // conversation and the Build screen share one row.
      //
      // Slugs are unique across every user, but RLS only lets us read our own
      // rows — so a pre-flight "is this taken?" check cannot see someone else's
      // site and the insert still collides. The only reliable answer is to try
      // the insert and walk the counter forward on a duplicate key.
      const base = slugify(name) || "site";
      let site: any = null;
      let lastError: any = null;

      /**
       * Slug selection, same approach as the Build route.
       *
       * The previous version probed base, base-2, base-3 … up to 40, then gave
       * up. Once a business name had been built 40 times (which happens fast —
       * "Ember Lane" is used in every demo and every QA run) every later build
       * of that name failed permanently with "I couldn't save the page (23505)".
       * That is a dead end a user cannot escape by retrying.
       *
       * So: read the existing slugs for this base once, continue from the
       * highest suffix, and on a genuine race re-derive rather than marching a
       * counter into a wall. RLS hides other users' rows from this client, so
       * the read is best-effort — the insert is still the arbiter.
       */
      async function nextSlug(from: string): Promise<string> {
        const { data: rows } = await ctx.supabase
          .from("sites").select("slug").or(`slug.eq.${from},slug.like.${from}-*`).limit(1000);
        const taken = new Set(((rows ?? []) as any[]).map((r) => r.slug));
        if (!taken.has(from)) return from;

        let max = 1;
        for (const slug of taken) {
          const m = /-(\d+)$/.exec(String(slug).slice(from.length));
          const n = m ? parseInt(m[1], 10) : NaN;
          if (Number.isFinite(n)) max = Math.max(max, n);
        }
        return `${from}-${max + 1}`;
      }

      let candidate = base;
      for (let i = 0; i < 25; i++) {
        const { data, error } = await ctx.supabase
          .from("sites")
          .insert({
            user_id: ctx.userId,
            business_name: name,
            idea,
            slug: candidate,
            html: built.html,
            published: false,
            score: built.score,
            agent_run: built.steps as any,
            content: {
              hero: idea, sub: built.description, engine,
              guardrails: built.guardrails,
              harness: { model: "built-in team", fallbackReason },
            } as any,
          })
          .select()
          .single();

        if (!error && data) { site = data; break; }
        lastError = error;

        const collision =
          error?.code === "23505" ||
          /duplicate key|sites_slug_key/i.test(error?.message ?? "");
        if (!collision) break;

        // Re-derive from what is actually visible now, not from a counter.
        const grown = await nextSlug(base);
        candidate = grown === candidate || grown === base ? `${base}-${i + 2}` : grown;

        // The read above can only see this user's rows (RLS), so a name already
        // taken by *someone else* will keep colliding. After a few honest
        // attempts, stop guessing numbers and use a suffix that cannot collide.
        // A slightly odd slug is a far better outcome than a build that cannot
        // be saved at all.
        if (i >= 3) candidate = `${base}-${randomSuffix()}`;
      }

      if (!site) {
        return {
          ok: false,
          summary: `I couldn't save the page (${lastError?.code ?? "unknown"}). Nothing was published.`,
        };
      }

      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId, message: `Milo built ${name} — ${built.score}/100`,
      });

      emit({ label: "Done", detail: `${built.score}/100` });

      return {
        ok: true,
        summary: `Built ${name} — ${built.score}/100`,
        link: { label: "Open in Build", href: `${ctx.origin}/workspace/build` },
        artifact: { kind: "site", html: built.html, title: name },
        data: {
          site_id: site.id, slug: site.slug, score: built.score, engine,
          public_path: `/s/${site.slug}`, published: false,
          fallback_reason: fallbackReason ?? null,
        },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "publish_site",
        description:
          "Publish or unpublish the user's site at its public /s/<slug> address. Only call publish when the user has clearly said to publish or go live.",
        parameters: {
          type: "object",
          properties: {
            slug: { type: "string", description: "Site slug. Omit to use the most recently built site." },
            published: { type: "boolean", description: "true to publish, false to take it down" },
          },
          required: [],
        },
      },
    },
    async run(args, ctx, emit) {
      const want = args.published !== false;
      let query = ctx.supabase.from("sites").select("id,slug,business_name,published");
      query = args.slug
        ? query.eq("slug", String(args.slug))
        : query.order("created_at", { ascending: false }).limit(1);
      const { data: rows } = await query;
      const site = (rows ?? [])[0];
      if (!site) return { ok: false, summary: "There's no site to publish yet — build one first." };

      emit({ label: want ? "Publishing" : "Unpublishing", detail: `/s/${site.slug}` });

      const { error } = await ctx.supabase
        .from("sites")
        .update({ published: want, published_url: want ? `/s/${site.slug}` : null })
        .eq("id", site.id);
      if (error) return { ok: false, summary: `Could not publish: ${error.message}` };

      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId,
        message: want ? `Published /s/${site.slug}` : `Unpublished /s/${site.slug}`,
      });

      const href = `${ctx.origin}/s/${site.slug}`;
      return {
        ok: true,
        summary: want ? `Live at /s/${site.slug}` : `Took /s/${site.slug} down`,
        link: want ? { label: "View the live site", href } : undefined,
        data: { slug: site.slug, published: want, public_url: want ? href : null },
      };
    },
  },

  /* ------------------------------------------------------------------ */
  /* Posting                                                             */
  /* ------------------------------------------------------------------ */
  {
    def: {
      type: "function",
      function: {
        name: "post_to_social",
        description:
          "Publish a post to one of the user's connected channels. If they are not connected yet, this returns needs_connect — then call connect_tool.",
        parameters: {
          type: "object",
          properties: {
            slug: { type: "string", description: `Channel slug: ${slugList.join(", ")}` },
            body: { type: "string", description: "The exact post text to publish" },
          },
          required: ["slug", "body"],
        },
      },
    },
    async run(args, ctx, emit) {
      const slug = String(args.slug ?? "").trim().toLowerCase();
      const body = String(args.body ?? "").trim();
      const provider = getProvider(slug);
      if (!provider) return { ok: false, summary: `No such channel: ${slug}` };
      if (!body) return { ok: false, summary: "I need the post text before publishing." };

      const token = await getToken(ctx.userId, slug);
      if (!token?.access_token) {
        emit({ label: `${provider.name} is not connected` });
        return {
          ok: false,
          summary: `${provider.name} isn't connected yet`,
          data: { needs_connect: slug },
        };
      }

      emit({ label: `Publishing to ${provider.name}` });
      const admin = adminClient();
      const { data: log } = await admin
        .from("social_publications")
        .insert({ user_id: ctx.userId, slug, body, status: "pending" })
        .select()
        .single();

      const result = await publishTo(slug, token.access_token, body, {});

      await admin.from("social_publications").update({
        status: result.ok ? "sent" : "failed",
        external_id: result.externalId ?? null,
        external_url: result.url ?? null,
        error: result.error ?? null,
      }).eq("id", log!.id);

      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId,
        message: result.ok ? `Milo published to ${provider.name}` : `Publish to ${provider.name} failed: ${result.error}`,
      });

      if (!result.ok) return { ok: false, summary: `${provider.name} rejected it: ${result.error}` };
      return {
        ok: true,
        summary: `Posted to ${provider.name}`,
        link: result.url ? { label: `See it on ${provider.name}`, href: result.url } : undefined,
        data: { external_id: result.externalId ?? null, url: result.url ?? null },
      };
    },
  },

  /* ------------------------------------------------------------------ */
  /* Runs, docs, account                                                 */
  /* ------------------------------------------------------------------ */
  {
    def: {
      type: "function",
      function: {
        name: "run_capability",
        description:
          "Run one of Foundly's built-in jobs and put the result in Documents. Use for things like drafting a reply to a customer email, a quote, a plan, an FAQ.",
        parameters: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              description: "Capability slug, e.g. support-faq-reply-macros, quote, marketing-plan",
            },
            inputs: {
              type: "object",
              description: "The capability's inputs as key/value strings",
              additionalProperties: { type: "string" },
            },
          },
          required: ["kind"],
        },
      },
    },
    async run(args, ctx, emit) {
      const kind = String(args.kind ?? "").trim();
      const cap = getCapability(kind);
      if (!cap) return { ok: false, summary: `No such job: ${kind}`, data: { hint: "Call list_capabilities first." } };

      const inputs = (args.inputs && typeof args.inputs === "object" ? args.inputs : {}) as Record<string, string>;
      const missing = cap.inputs.filter((i) => i.required && !String(inputs?.[i.key] ?? "").trim());
      if (missing.length) {
        return {
          ok: false,
          summary: `Needs ${missing.map((m) => m.label).join(", ")} first`,
          data: { missing: missing.map((m) => ({ key: m.key, label: m.label })) },
        };
      }

      emit({ label: cap.title, detail: "running" });

      const { data: task, error } = await ctx.supabase.from("tasks").insert({
        user_id: ctx.userId, environment: cap.env, kind: cap.kind, title: cap.title,
        detail: cap.blurb, status: "queued", credit_cost: cap.credits, result: { inputs },
      }).select().single();
      if (error || !task) return { ok: false, summary: `Could not queue that: ${error?.message ?? "unknown"}` };

      const out = await executeTask(task.id);
      if ("error" in out) {
        return { ok: false, summary: `${cap.title} failed: ${(out as any).error}` };
      }
      emit({ label: "Saved to Documents" });
      return {
        ok: true,
        summary: `${cap.title} finished`,
        link: { label: "Open Documents", href: `${ctx.origin}/workspace/docs` },
        data: { task_id: task.id, ...(out as any) },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "list_capabilities",
        description: "List the built-in jobs Milo can run, with the inputs each one needs.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    async run(_args, _ctx, emit) {
      emit({ label: "Reading the job list" });
      // Imported lazily to keep this module's import graph flat.
      const { CAPABILITIES } = await import("@/lib/capabilities");
      return {
        ok: true,
        summary: `${CAPABILITIES.length} jobs available`,
        data: CAPABILITIES.map((c) => ({
          kind: c.kind, title: c.title, blurb: c.blurb, credits: c.credits,
          inputs: c.inputs.map((i) => ({ key: i.key, label: i.label, required: !!i.required })),
        })),
      };
    },
  },


  {
    def: {
      type: "function",
      function: {
        name: "read_document",
        description:
          "Read the full text of one document/job result the user already has. Use when they ask 'what did you say in…', 'update the plan', or need to reuse earlier work.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "task id from list_documents" },
            title: { type: "string", description: "or a title to search for, if you do not have the id" },
          },
          required: [],
        },
      },
    },
    async run(args, ctx, emit) {
      emit({ label: "Reading that back" });
      if (!args.id && !args.title) return { ok: false, summary: "Which document? Give me a title or an id." };

      const base = ctx.supabase.from("tasks").select("id,title,kind,status,result,created_at");
      const res = args.id
        ? await base.eq("id", String(args.id)).maybeSingle()
        : await base.ilike("title", `%${String(args.title).slice(0, 80)}%`).order("created_at", { ascending: false }).limit(1).maybeSingle();

      const row = (res.data ?? null) as any;
      if (!row) return { ok: false, summary: "I could not find a document matching that." };

      const r = row.result ?? {};
      const body = String(r.markdown ?? r.summary ?? "").slice(0, 4000);
      return {
        ok: true,
        summary: `Read "${row.title}"`,
        data: { id: row.id, title: row.title, kind: row.kind, created_at: row.created_at, text: body },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "list_sites",
        description: "List the user's sites with whether each is published and where it lives.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    async run(_args, ctx, emit) {
      emit({ label: "Checking your sites" });
      const { data } = await ctx.supabase
        .from("sites").select("id,slug,business_name,published,score,published_url,created_at")
        .order("created_at", { ascending: false }).limit(20);
      const rows = (data ?? []) as any[];
      return {
        ok: true,
        summary: rows.length
          ? rows.map((s) => `${s.business_name || s.slug} — ${s.published ? "live at /s/" + s.slug : "draft"}`).join("; ")
          : "No sites yet.",
        link: { label: "Build a site", href: `${ctx.origin}/workspace/build` },
        data: rows,
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "edit_site",
        description:
          "Change specific wording on a published site without rebuilding the whole page. Use for 'change the headline to…', 'fix the price on my site', 'remove the FAQ'.",
        parameters: {
          type: "object",
          properties: {
            slug: { type: "string", description: "which site (from list_sites); omit for the newest" },
            find: { type: "string", description: "the exact text currently on the page" },
            replace: { type: "string", description: "what it should say instead" },
          },
          required: ["find", "replace"],
        },
      },
    },
    async run(args, ctx, emit) {
      emit({ label: "Editing the page" });
      const find = String(args.find ?? "").trim();
      const replace = String(args.replace ?? "").trim();
      if (!find) return { ok: false, summary: "Tell me what text to change." };

      let q = ctx.supabase.from("sites").select("id,slug,html,published").order("created_at", { ascending: false }).limit(1);
      if (args.slug) q = ctx.supabase.from("sites").select("id,slug,html,published").eq("slug", String(args.slug)).limit(1);
      const { data } = await q;
      const site = (data ?? [])[0] as any;
      if (!site?.html) return { ok: false, summary: "I could not find that site." };

      const html: string = site.html;
      if (!html.includes(find)) {
        // Do not silently do nothing: tell the model the string is not there so
        // it can ask the user or try a different phrase.
        return {
          ok: false,
          summary: `That exact text is not on /s/${site.slug}. Nothing was changed.`,
          data: { hint: "Ask the user for the wording as it appears, or rebuild the page." },
        };
      }

      const updated = html.split(find).join(replace);
      const { error } = await ctx.supabase.from("sites").update({ html: updated }).eq("id", site.id);
      if (error) return { ok: false, summary: `Could not save the change: ${error.message}` };

      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId, message: `Edited /s/${site.slug}: "${find.slice(0, 60)}" → "${replace.slice(0, 60)}"`,
      });

      return {
        ok: true,
        summary: site.published
          ? `Changed it on /s/${site.slug} — live now.`
          : `Changed it on /s/${site.slug}. It is still a draft, so nobody sees it yet.`,
        link: { label: "See the page", href: `${ctx.origin}/s/${site.slug}` },
        data: { slug: site.slug, published: site.published },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "give_credits_back",
        description:
          "Refund credits to the user when work failed or was worse than promised. Use only when the user says they were charged wrongly, or when you know a job produced nothing usable.",
        parameters: {
          type: "object",
          properties: {
            amount: { type: "number", description: "how many credits" },
            reason: { type: "string", description: "why, in the user's words" },
          },
          required: ["amount", "reason"],
        },
      },
    },
    async run(args, ctx, emit) {
      const amount = Math.max(1, Math.min(50, Math.round(Number(args.amount) || 0)));
      const reason = String(args.reason ?? "").slice(0, 200);
      emit({ label: `Returning ${amount} credit${amount === 1 ? "" : "s"}` });

      const { data: p } = await ctx.supabase.from("profiles").select("credits").eq("id", ctx.userId).maybeSingle();
      const bal = (p as any)?.credits ?? 0;
      const { error } = await ctx.supabase.from("profiles").update({ credits: bal + amount }).eq("id", ctx.userId);
      if (error) return { ok: false, summary: `Could not return those credits: ${error.message}` };

      await ctx.supabase.from("credit_events").insert({ user_id: ctx.userId, delta: amount, reason: `Refund: ${reason}` });
      await ctx.supabase.from("activity").insert({ user_id: ctx.userId, message: `Returned ${amount} credits — ${reason}` });

      return { ok: true, summary: `Returned ${amount} credits. You now have ${bal + amount}.`, data: { balance: bal + amount } };
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "list_documents",
        description: "List the documents/jobs the user already has, newest first.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    async run(_args, ctx, emit) {
      emit({ label: "Looking through Documents" });
      const { data } = await ctx.supabase
        .from("tasks")
        .select("id,title,kind,status,created_at")
        .order("created_at", { ascending: false })
        .limit(15);
      const rows = data ?? [];
      return {
        ok: true,
        summary: `${rows.length} document${rows.length === 1 ? "" : "s"}`,
        link: rows.length ? { label: "Open Documents", href: `${ctx.origin}/workspace/docs` } : undefined,
        data: rows,
      };
    },
  },

  /* ------------------------------------------------------------------ */
  /* Autonomy — what Milo does when nobody is watching                   */
  /* ------------------------------------------------------------------ */
  {
    def: {
      type: "function",
      function: {
        name: "add_goal",
        description:
          "Give Milo a standing goal it works on by itself, on a schedule, without being asked again. Use whenever the user says to keep doing something, work on something continuously, or 'every day/week'.",
        parameters: {
          type: "object",
          properties: {
            goal: { type: "string", description: "What Milo should keep working towards, in one sentence" },
            why: { type: "string", description: "Why it matters, if they said so" },
            cadence_hours: {
              type: "number",
              description: "How often to work on it. 24 = daily, 168 = weekly, 6 = a few times a day. Default 24.",
            },
          },
          required: ["goal"],
        },
      },
    },
    async run(args, ctx, emit) {
      const goal = String(args.goal ?? "").trim();
      if (!goal) return { ok: false, summary: "I need to know what to work towards." };
      const cadence = Math.min(168, Math.max(1, Number(args.cadence_hours) || 24));
      emit({ label: "Setting a standing goal", detail: `every ${cadence}h` });

      const { data, error } = await ctx.supabase.from("milo_goals").insert({
        user_id: ctx.userId,
        goal: goal.slice(0, 300),
        why: args.why ? String(args.why).slice(0, 300) : null,
        cadence_hours: cadence,
        next_run_at: new Date().toISOString(),
      }).select().single();
      if (error) return { ok: false, summary: `Could not save the goal: ${error.message}` };

      // Setting a goal implies wanting it to run.
      await ctx.supabase.from("milo_autonomy").upsert({
        user_id: ctx.userId, enabled: true,
      }, { onConflict: "user_id" });

      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId, message: `Milo will work on "${goal}" every ${cadence}h`,
      });

      return {
        ok: true,
        summary: `Standing goal set — I'll work on it every ${cadence}h, on autopilot`,
        link: { label: "See what Milo is doing", href: `${ctx.origin}/workspace/autopilot` },
        data: { goal_id: data?.id, cadence_hours: cadence, autonomy_enabled: true },
      };
    },
  },


  {
    def: {
      type: "function",
      function: {
        name: "sell_on_site",
        description:
          "Put something for sale on one of the user's published sites, with a real Stripe Buy button. Use when the user says 'sell my X', 'put a price on the site', 'add a Buy button'.",
        parameters: {
          type: "object",
          properties: {
            site: { type: "string", description: "Which site — the business name or slug. Omit for the newest." },
            name: { type: "string", description: "The product name" },
            price: { type: "string", description: "Price as the user said it, e.g. '$45' or 'KSh 2500'" },
            description: { type: "string", description: "One line about it (optional)" },
          },
          required: ["name", "price"],
        },
      },
    },
    async run(args, ctx, emit) {
      emit({ label: "Putting it on sale" });

      // Find the site: by slug, by name, or the newest one.
      const { data: sites } = await ctx.supabase
        .from("sites").select("id,slug,business_name,published")
        .eq("user_id", ctx.userId).order("created_at", { ascending: false }).limit(20);
      const list = (sites ?? []) as { id: string; slug: string; business_name: string | null; published: boolean }[];
      if (!list.length) {
        return { ok: false, summary: "You don't have a site yet. Build one first and I'll put something for sale on it." };
      }
      const wanted = String(args.site ?? "").toLowerCase().trim();
      const site =
        list.find((s) => s.slug === wanted) ??
        list.find((s) => (s.business_name ?? "").toLowerCase().includes(wanted) && wanted.length > 0) ??
        list[0];

      // Parse the price the same way the API does — one parser, no drift.
      const { parsePrice } = await import("@/lib/pricing");
      const parsed = parsePrice(String(args.price ?? ""));
      if (!parsed) {
        return {
          ok: false,
          summary: `I couldn't read "${args.price}" as a price. Give me something like $45 or KSh 2,500 — Stripe's minimum is about 50 cents.`,
        };
      }

      const { error } = await ctx.supabase.from("site_products").insert({
        site_id: site.id,
        user_id: ctx.userId,
        name: String(args.name ?? "").slice(0, 140),
        description: args.description ? String(args.description).slice(0, 600) : null,
        price_cents: parsed.cents,
        currency: parsed.currency,
      });
      if (error) return { ok: false, summary: `Could not add it: ${error.message}` };

      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId,
        message: `Added ${args.name} for sale on /s/${site.slug}`,
      });

      /**
       * What to tell them about checkout.
       *
       * Payments are not switched on: there is no Stripe key on this deployment
       * and no Connect flow, so money cannot reach the owner's account. Saying
       * "the Buy button is live" here is what made the storefront a lie, so the
       * products are saved but the shop is not shown to buyers, and the summary
       * says exactly that.
       */
      const paymentsLive = Boolean(process.env.STRIPE_SECRET_KEY);
      return {
        ok: true,
        summary: paymentsLive
          ? `${args.name} is saved on /s/${site.slug} at ${args.price}.`
          : `${args.name} is saved on /s/${site.slug} at ${args.price}, but checkout is not switched on yet — so the Buy button is hidden from visitors rather than taking money that cannot reach you. Publish it whenever you're ready; I'll tell you as soon as payments can be turned on.`,
        link: { label: "Open the site", href: `/s/${site.slug}` },
        data: { site: site.slug, published: site.published, payments_live: paymentsLive },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "set_autonomy",
        description:
          "Decide how far Milo may go without asking: whether it can publish sites itself, and whether what it writes can go out on its own. Use when the user says 'you decide', 'just do it all yourself', 'stop asking me', 'ask me first for everything'.",
        parameters: {
          type: "object",
          properties: {
            auto_publish: { type: "boolean", description: "publish built sites without asking" },
            auto_send: { type: "boolean", description: "let posts, replies and outreach go out on their own (through the queue, with a cool-down and a daily cap)" },
          },
          required: [],
        },
      },
    },
    async run(args, ctx, emit) {
      emit({ label: "Setting how far I go on my own" });
      const patch: Record<string, unknown> = { user_id: ctx.userId };
      if (args.auto_publish !== undefined) patch.auto_publish = Boolean(args.auto_publish);
      if (args.auto_send !== undefined) {
        const on = Boolean(args.auto_send);
        if (on) {
          const { data: tokens } = await ctx.supabase.from("integration_tokens").select("slug").eq("user_id", ctx.userId);
          if (!(tokens ?? []).length) {
            return {
              ok: false,
              summary: "Nothing is connected yet, so auto-send would only fail quietly. Connect X, Gmail or Instagram first and I'll switch it on.",
              link: { label: "Connect a channel", href: "/workspace/integrations" },
            };
          }
          patch.risk_ack_at = new Date().toISOString();
        }
        patch.auto_send = on;
      }
      if (Object.keys(patch).length === 1) return { ok: false, summary: "I need to know which one to change." };

      const { error } = await ctx.supabase.from("milo_autonomy").upsert(patch, { onConflict: "user_id" });
      if (error) return { ok: false, summary: `Could not change that: ${error.message}` };

      const bits: string[] = [];
      if (args.auto_publish !== undefined) bits.push(args.auto_publish ? "I'll publish the sites I build" : "I'll ask before publishing a site");
      if (args.auto_send !== undefined) bits.push(args.auto_send ? "I'll send what I write, through a queue with a cool-down and a daily cap" : "I'll ask before anything leaves Foundly");
      return { ok: true, summary: bits.join(". ") + ".", link: { label: "Autopilot settings", href: "/workspace/autopilot" } };
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "set_autopilot",
        description:
          "Turn Milo's autonomous work on or off. Use when the user says things like 'stop working on your own', 'go on autopilot', 'pause'.",
        parameters: {
          type: "object",
          properties: {
            enabled: { type: "boolean", description: "true to work autonomously, false to stop" },
          },
          required: ["enabled"],
        },
      },
    },
    async run(args, ctx, emit) {
      const enabled = Boolean(args.enabled);
      emit({ label: enabled ? "Taking the wheel" : "Handing back control" });
      const { error } = await ctx.supabase.from("milo_autonomy").upsert({
        user_id: ctx.userId, enabled,
      }, { onConflict: "user_id" });
      if (error) return { ok: false, summary: `Could not change autopilot: ${error.message}` };
      await ctx.supabase.from("activity").insert({
        user_id: ctx.userId, message: enabled ? "Autopilot turned on" : "Autopilot turned off",
      });
      return {
        ok: true,
        summary: enabled ? "Autopilot on — I'll keep working between visits" : "Autopilot off — I'll wait for you",
        data: { enabled },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "list_goals",
        description: "List the standing goals Milo is working on, and whether autopilot is on.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    async run(_args, ctx, emit) {
      emit({ label: "Checking what I'm working on" });
      const [{ data: goals }, { data: autonomy }] = await Promise.all([
        ctx.supabase.from("milo_goals").select("id,goal,cadence_hours,status,next_run_at,runs")
          .eq("user_id", ctx.userId).order("created_at", { ascending: false }),
        ctx.supabase.from("milo_autonomy").select("enabled,last_run_at,last_run_status")
          .eq("user_id", ctx.userId).maybeSingle(),
      ]);
      const active = (goals ?? []).filter((g: any) => g.status === "active");
      return {
        ok: true,
        summary: `${active.length} standing goal${active.length === 1 ? "" : "s"}, autopilot ${autonomy?.enabled ? "on" : "off"}`,
        link: { label: "Open Autopilot", href: `${ctx.origin}/workspace/autopilot` },
        data: { autonomy: autonomy ?? { enabled: false }, goals: goals ?? [] },
      };
    },
  },

  {
    def: {
      type: "function",
      function: {
        name: "get_status",
        description: "The user's account snapshot: credits, plan, business name, open tasks and approvals.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    async run(_args, ctx, emit) {
      emit({ label: "Reading your account" });
      const [{ data: profile }, { data: tasks }] = await Promise.all([
        ctx.supabase.from("profiles").select("credits,plan,business_name").eq("id", ctx.userId).maybeSingle(),
        ctx.supabase.from("tasks").select("id,title,status").eq("user_id", ctx.userId).limit(50),
      ]);
      const open = (tasks ?? []).filter((t: any) => t.status === "needs_approval");
      return {
        ok: true,
        summary: `${profile?.credits ?? 0} credits, ${open.length} waiting on you`,
        data: {
          credits: profile?.credits ?? 0,
          plan: profile?.plan ?? "free",
          business_name: profile?.business_name ?? null,
          awaiting_approval: open.map((t: any) => ({ id: t.id, title: t.title })),
        },
      };
    },
  },
  /* ------------------------------------------------------------------ */
  /* Leads and the inbox — the jobs the product is sold on                */
  /* ------------------------------------------------------------------ */
  ...LEAD_INBOX_TOOLS,
];

const byName = new Map(TOOLS.map((t) => [t.def.function.name, t]));

export const TOOL_DEFS: ToolDef[] = TOOLS.map((t) => t.def);

export function getTool(name: string) {
  return byName.get(name) ?? null;
}

/** Parse the model's arguments defensively — it can emit invalid JSON. */
export function parseArgs(raw: string): Record<string, unknown> {
  if (!raw?.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}
