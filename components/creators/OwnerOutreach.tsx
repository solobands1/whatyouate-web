"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BackToOwner, Card } from "./Shell";
import {
  errorText,
  outreachCommented,
  outreachDecide,
  outreachDecideBlock,
  outreachList,
  outreachReplies,
  outreachReplyApprove,
  outreachReplyDraft,
  outreachInboxes,
  outreachReplySet,
  outreachSettings,
  outreachUpdateHook,
  ownerReport,
  sb,
  type OutreachContact,
  type OutreachData,
  type OutreachReply,
  type OutreachInboxView,
  type OwnerReport,
} from "./api";
import { BODY, INK } from "../site";

// The owner's creator outreach queue (/creators/owner/outreach): totals, sending on/off and pause, then creators in
// blocks of 15 to approve or skip. The app server's cron sends the approved ones (email 1, then day 4 and day 10) and
// stops for anyone who replies, signs up, says no thanks or bounces. Everything comes from owner_outreach_* in
// outreach.sql, which refuses anyone who isn't an owner, so the page itself holds nothing private.

const FAINT = "#8FA3C0";
const BLUE = "#2F6FC4";
const GREEN = "#2E9E6A";
const RED = "#C2410C";

const STATUS: Record<OutreachContact["status"], { label: string; color: string; bg: string }> = {
  queued: { label: "Waiting", color: BODY, bg: "#EEF2F8" },
  sent: { label: "", color: BLUE, bg: "#EEF5FE" },
  done: { label: "No Reply", color: FAINT, bg: "#F3F5F9" },
  replied: { label: "Replied", color: "#B45309", bg: "#FFF4E0" },
  joined: { label: "Signed Up", color: GREEN, bg: "#E8F6EF" },
  opted_out: { label: "No Thanks", color: FAINT, bg: "#F3F5F9" },
  bounced: { label: "Bounced", color: RED, bg: "#FDECE6" },
};

function statusOf(c: OutreachContact) {
  if (c.decision === "skip") return { label: "Not Sending", color: FAINT, bg: "#F3F5F9" };
  if (c.status === "sent") return { label: c.sent.length === 1 ? "Email 1 Sent" : `Follow-up ${c.sent.length - 1} Sent`, color: BLUE, bg: "#EEF5FE" };
  if (c.status === "queued") return c.decision === "approve" ? { label: "Approved", color: GREEN, bg: "#E8F6EF" } : { label: "Needs Review", color: BODY, bg: "#EEF2F8" };
  return STATUS[c.status];
}

const shortDate = (ts: number) => new Date(ts).toLocaleDateString("en-CA", { month: "short", day: "numeric" });
const isoDate = (iso: string) => shortDate(Date.parse(iso));
/** "added Oct 31", or "added Oct 25 to Nov 1" when a block was filled over several days. */
const addedLabel = (rows: OutreachContact[]) => {
  const days = [...new Set(rows.map((r) => r.addedAt).filter((d): d is string => !!d).sort().map(isoDate))];
  return days.length ? `added ${days[0]}${days.length > 1 ? ` to ${days[days.length - 1]}` : ""}` : "";
};

function Pill({ s }: { s: { label: string; color: string; bg: string } }) {
  return (
    <span className="inline-block whitespace-nowrap rounded-full px-2.5 py-1 text-[12px] font-semibold" style={{ color: s.color, background: s.bg }}>
      {s.label}
    </span>
  );
}

export default function OwnerOutreach() {
  const router = useRouter();
  const [data, setData] = useState<OutreachData | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "notOwner" | "error">("loading");
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<OutreachContact | null>(null);
  const [confirmLive, setConfirmLive] = useState(false);
  // All-time creator-code results (the owner report). If it can't load, those two cards show a dash.
  const [report, setReport] = useState<OwnerReport | null>(null);
  // Replies waiting on the owner. If the replies table isn't there yet this stays empty and nothing breaks.
  const [replies, setReplies] = useState<OutreachReply[]>([]);
  // Per-inbox status from the cron's snapshot. Stays null (and the strip stays hidden) until the first run after the update.
  const [inboxView, setInboxView] = useState<OutreachInboxView | null>(null);

  const [refreshing, setRefreshing] = useState(false);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const load = useCallback(async () => {
    setRefreshing(true);
    const { data: session } = await sb().auth.getSession();
    if (!session.session) {
      router.replace(`/creators/login?next=${encodeURIComponent("/creators/owner/outreach")}`);
      return;
    }
    try {
      setData(await outreachList());
      ownerReport().then(setReport).catch(() => setReport(null));
      outreachReplies().then(setReplies).catch(() => setReplies([]));
      outreachInboxes().then(setInboxView).catch(() => setInboxView(null));
      setState("ready");
      setLoadedAt(Date.now());
    } catch (e) {
      setState(/not_owner/.test(String((e as { message?: string })?.message)) ? "notOwner" : "error");
    } finally {
      setRefreshing(false);
    }
  }, [router]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      setMessage(null); // success needs no banner: the page itself shows the change. Only errors are shown.
      void done;
    } catch (e) {
      setMessage(errorText(e));
    }
    await load();
  };

  // Three places, so nobody already emailed ever shows up as someone new to review:
  //   To Review: creators not emailed yet (needs review or approved and waiting), grouped by block.
  //   In Progress: emailed and still in the sequence (follow-ups to come).
  //   No Longer Emailing: replied, signed up, no thanks, bounced, finished with no reply, or set to Don't Send.
  const groups = useMemo(() => {
    const all = data?.contacts ?? [];
    const notSent = all.filter((c) => !c.sent.length && c.decision !== "skip" && c.status === "queued");
    const by = new Map<number, OutreachContact[]>();
    for (const c of notSent) by.set(c.block, [...(by.get(c.block) ?? []), c]);
    return {
      review: [...by.entries()].sort((a, b) => a[0] - b[0]).map(([block, rows]) => ({ block, rows })),
      inProgress: all.filter((c) => c.sent.length && c.status === "sent"),
      finished: all.filter((c) => c.decision === "skip" || !["queued", "sent"].includes(c.status)),
    };
  }, [data]);

  if (state === "loading") return <p className="py-24 text-center text-[15px]" style={{ color: BODY }}>Loading…</p>;
  if (state !== "ready" || !data) {
    return (
      <Card className="px-7 py-9 text-center">
        <h1 className="text-[22px] font-bold tracking-[-0.03em]" style={{ color: INK }}>{state === "notOwner" ? "Not Allowed" : "Couldn't Load"}</h1>
        <p className="mt-3 text-[15.5px] leading-[1.6]" style={{ color: BODY }}>
          {state === "notOwner" ? "This page is only for the program's owners." : "Something went wrong loading outreach. Try again in a moment."}
        </p>
      </Card>
    );
  }

  const { settings, stats } = data;
  const waiting = data.contacts.filter((c) => c.decision === "pending").length;
  const approvedQueued = data.contacts.filter((c) => c.decision === "approve" && c.status === "queued").length;
  // Emails sent per step come from the contacts themselves, so no database change is needed.
  const sentAt = (step: number) => data.contacts.filter((c) => c.sent.some((x) => x.step === step)).length;
  const replyRate = stats.contacted ? Math.round((stats.replied / stats.contacted) * 100) : 0;
  const dash = (n: number | undefined) => (n === undefined ? "–" : n);
  const totals = [
    { label: "Email 1 Sent", value: sentAt(1), note: `${stats.contacted} creators contacted` },
    { label: "Follow-up 1 Sent", value: sentAt(2), note: "Day 4" },
    { label: "Follow-up 2 Sent", value: sentAt(3), note: "Day 10" },
    { label: "Replies", value: stats.replied, note: stats.contacted ? `${replyRate}% of creators contacted` : undefined },
    { label: "Signed Up", value: stats.joined, note: "Joined the program" },
    { label: "No Thanks", value: stats.optedOut, note: stats.bounced ? `${stats.bounced} bounced` : undefined },
    { label: "App Signups From Creator Codes", value: dash(report?.signups), note: "From their links and codes" },
    { label: "Paying From Creator Codes", value: dash(report?.newPaying), note: "Earning commission" },
  ];

  return (
    <div className="-mt-6 sm:-mt-10">
      <div className="mx-auto max-w-[65rem]">
        <BackToOwner />
        <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-[clamp(28px,4.4vw,40px)] font-bold leading-[1.1] tracking-[-0.04em]">Outreach</h1>
            <p className="mt-1 text-[14px]" style={{ color: BODY }}>
              Emails go out on their own. Replies that are waiting on you are first, then the creator list.
            </p>
          </div>
          <div className="flex flex-col items-end">
            <button type="button" onClick={() => load()} disabled={refreshing} className="text-[14px] font-semibold disabled:opacity-60" style={{ color: BLUE }}>
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
            {loadedAt && !refreshing && (
              <span className="mt-0.5 text-[12px]" style={{ color: FAINT }}>
                Updated {new Date(loadedAt).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" })}
              </span>
            )}
          </div>
        </div>

        {message && (
          <div className="mt-5 rounded-2xl px-5 py-3.5 text-[14px] font-medium" style={{ background: "#EEF5FE", color: INK }}>
            {message}
          </div>
        )}

        {/* Sending switch and pause */}
        <Card className="mt-6 flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div>
            <p className="text-[15px] font-semibold" style={{ color: INK }}>
              {!settings.live ? "Sending Is Off" : settings.paused ? "Paused" : "Sending"}
            </p>
            <p className="text-[13px]" style={{ color: BODY }}>
              {!settings.live
                ? "Nothing goes out until you turn sending on."
                : settings.paused
                  ? `Nothing is going out, follow-ups included, until you resume.${inboxView?.reason ? ` Why it paused: ${inboxView.reason}.` : ""}`
                  : `Monday to Friday, 9:30 to 3:30 in their time zone${inboxView?.inboxes.length ? `, from ${inboxView.inboxes.length} inboxes` : ""}. ${approvedQueued} approved and waiting.`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {!settings.live ? (
              <button type="button" onClick={() => setConfirmLive(true)} className="rounded-full px-4 py-2 text-[14px] font-semibold text-white" style={{ background: INK }}>
                Turn On Sending
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => act(() => outreachSettings(null, !settings.paused), settings.paused ? "Resumed." : "Paused. Nothing will send until you resume.")}
                  className="rounded-full px-4 py-2 text-[14px] font-semibold text-white"
                  style={{ background: settings.paused ? GREEN : RED }}
                >
                  {settings.paused ? "Resume" : "Pause"}
                </button>
                <button type="button" onClick={() => act(() => outreachSettings(false, null), "Sending is off.")} className="rounded-full px-4 py-2 text-[14px] font-semibold ring-1 ring-[#16233B]/[0.12]" style={{ color: INK }}>
                  Turn Off
                </button>
              </>
            )}
          </div>
        </Card>

        {/* Totals */}
        <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
          {totals.map((t) => (
            <div key={t.label} className="rounded-2xl bg-white/80 px-4 py-3.5 ring-1" style={{ ["--tw-ring-color" as string]: "#16233B10" }}>
              <p className="text-[12px] font-medium" style={{ color: BODY }}>{t.label}</p>
              <p className="text-[22px] font-bold leading-[1.3] tracking-[-0.02em] tabular-nums" style={{ color: INK }}>{t.value}</p>
              {t.note && <p className="mt-0.5 text-[12px]" style={{ color: FAINT }}>{t.note}</p>}
            </div>
          ))}
        </div>
        {inboxView && inboxView.inboxes.length > 0 && (
          <div className="mt-5">
            <p className="mb-2 text-[13px] font-bold tracking-[0.04em]" style={{ color: BODY }}>SENDING INBOXES</p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {inboxView.inboxes.map((ib) => (
                <div key={ib.name} className="rounded-2xl bg-white/80 px-4 py-3.5 ring-1" style={{ ["--tw-ring-color" as string]: "#16233B10" }}>
                  <p className="truncate text-[12px] font-medium" style={{ color: BODY }}>{ib.address}</p>
                  <p className="text-[22px] font-bold leading-[1.3] tracking-[-0.02em] tabular-nums" style={{ color: ib.disabled ? RED : INK }}>
                    {ib.disabled ? "Switched Off" : ib.cap === 0 ? `Starts ${shortDate(Date.parse(`${ib.sendStart}T12:00:00`))}` : `${ib.sentToday} of ${ib.cap}`}
                  </p>
                  <p className="mt-0.5 text-[12px]" style={{ color: ib.fails ? RED : FAINT }}>
                    {ib.fails ? `${ib.fails} send failure${ib.fails === 1 ? "" : "s"} in a row` : ib.cap === 0 || ib.disabled ? "Not sending" : "Sent today, out of today's limit"}
                  </p>
                </div>
              ))}
            </div>
            {inboxView.oldInboxSentToday > 0 && (
              <p className="mt-2 text-[12px]" style={{ color: FAINT }}>
                The old address sent {inboxView.oldInboxSentToday} follow-up{inboxView.oldInboxSentToday === 1 ? "" : "s"} today, on threads it started earlier. It never sends new first emails.
              </p>
            )}
          </div>
        )}
        <NeedsReply replies={replies} contacts={data.contacts} act={act} />
        {waiting > 0 && (
          <p className="mt-4 text-[14px] font-medium" style={{ color: INK }}>
            {waiting} creator{waiting === 1 ? "" : "s"} waiting for your review.
          </p>
        )}
      </div>

      {/* Creator list: out of the way. Sending is automatic, so there is nothing to approve here. */}
      <div className="mx-auto max-w-[65rem]">
        <details className="mt-10">
        <summary className="cursor-pointer text-[15px] font-semibold" style={{ color: BODY }}>
          Creator List ({data.contacts.length})
        </summary>
        {groups.review.map((b) => (
          <Block key={b.block} block={b.block} rows={b.rows} act={act} onEdit={setEditing} />
        ))}
        {!groups.review.length && (
          <Card className="mt-8 px-6 py-8 text-center text-[14.5px]">
            <span style={{ color: BODY }}>Nobody new to review. Next week&apos;s block is added on Friday.</span>
          </Card>
        )}
        {groups.inProgress.length > 0 && (
          <List title="In Progress" note="Emailed, follow-ups still to come" rows={groups.inProgress} act={act} onEdit={setEditing} />
        )}
        {groups.finished.length > 0 && (
          <details className="mt-8">
            <summary className="cursor-pointer text-[15px] font-semibold" style={{ color: INK }}>
              No Longer Emailing ({groups.finished.length})
            </summary>
            <List title="" note="" rows={groups.finished} act={act} onEdit={setEditing} />
          </details>
        )}
        </details>
      </div>

      {editing && (
        <EditLine
          c={editing}
          onClose={() => setEditing(null)}
          onSave={(hook) => {
            const c = editing;
            setEditing(null);
            act(() => outreachUpdateHook(c.id, hook), `Saved ${c.firstName}'s line.`);
          }}
        />
      )}
      {confirmLive && (
        <Modal onClose={() => setConfirmLive(false)}>
          <h2 className="text-[20px] font-bold tracking-[-0.02em]" style={{ color: INK }}>Turn On Sending?</h2>
          <p className="mt-2 text-[14.5px] leading-[1.6]" style={{ color: BODY }}>
            Approved creators start getting email 1 at the next send window (Monday to Friday, 9:30 to 3:30 their time). You&apos;ll get a preview email each morning, and you can pause anytime here.
          </p>
          <p className="mt-2 text-[14px] font-medium" style={{ color: RED }}>Check the App Store shows Integrity Stack Inc. as the seller first.</p>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmLive(false)} className="rounded-full px-4 py-2 text-[14px] font-semibold" style={{ color: INK }}>
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmLive(false);
                act(() => outreachSettings(true, false), "Sending is on.");
              }}
              className="rounded-full px-4 py-2 text-[14px] font-semibold text-white"
              style={{ background: INK }}
            >
              Turn On
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

const KIND: Record<OutreachReply["kind"], { label: string; color: string; bg: string }> = {
  interested: { label: "Interested", color: "#1E7A3C", bg: "#E7F6EC" },
  pay: { label: "Asks About Pay", color: "#8A5A00", bg: "#FFF3DC" },
  question: { label: "Has A Question", color: BLUE, bg: "#EEF5FE" },
  decline: { label: "No Thanks", color: FAINT, bg: "#F3F5F9" },
  other: { label: "Replied", color: BODY, bg: "#EEF2F8" },
};

const when = (iso: string) => {
  const d = new Date(iso);
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  const t = d.toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" });
  return days <= 0 ? `today ${t}` : days === 1 ? `yesterday ${t}` : `${d.toLocaleDateString("en-CA", { month: "short", day: "numeric" })}`;
};

/** Creators who wrote back and are still waiting on an answer, newest first, with a suggested reply to copy. */
function NeedsReply({ replies, contacts, act }: { replies: OutreachReply[]; contacts: OutreachContact[]; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  // One card per creator: their latest open message. Older open messages from the same creator sit under it.
  // Declines ("no thanks") need nothing from you, and auto-replies are never saved, so neither shows up here.
  const open = replies.filter((r) => (r.state === "open" || r.state === "send_failed") && r.kind !== "decline");
  const sending = replies.filter((r) => r.state === "sending");
  const byContact = new Map<string, OutreachReply[]>();
  for (const r of open) byContact.set(r.contactId, [...(byContact.get(r.contactId) ?? []), r]);
  const cards = [...byContact.values()].map((rs) => rs[0]).sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  const closedReplies = replies.filter((r) => !open.includes(r) && r.state !== "sending");
  const closedContacts = contacts.filter((c) => c.status === "opted_out" || c.status === "bounced");
  const closedCount = new Set([...closedReplies.map((r) => r.contactId), ...closedContacts.map((c) => c.id)]).size;
  return (
    <section className="mt-8">
      <h2 className="flex items-center gap-2.5 text-[19px] font-bold tracking-[-0.02em]" style={{ color: INK }}>
        Needs Your Reply
        {cards.length > 0 && <span className="rounded-full px-2.5 py-0.5 text-[13px] font-bold text-white" style={{ background: "#E5484D" }}>{cards.length}</span>}
      </h2>
      {!cards.length && (
        <Card className="mt-3 px-6 py-7 text-center text-[14.5px]">
          <span style={{ color: BODY }}>Nobody is waiting on you. A creator who writes back shows up here with a reply ready to copy.</span>
        </Card>
      )}
      {cards.map((r) => (
        <ReplyCard key={r.id} r={r} older={(byContact.get(r.contactId) ?? []).length - 1} act={act} />
      ))}
      {sending.map((r) => (
        <Card key={r.id} className="mt-3 flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <p className="text-[14px]" style={{ color: INK }}>
            <span className="font-semibold">{r.fullName || r.firstName}</span>
            <span style={{ color: BODY }}> · your reply is approved and sending (within about 5 minutes)</span>
          </p>
          <button type="button" onClick={() => act(() => outreachReplySet(r.id, "open"), `Put ${r.firstName}'s reply back. Nothing was sent.`)} className="rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold" style={{ background: "#F4F7FC", color: BODY }}>
            Put Back
          </button>
        </Card>
      ))}
      {closedCount > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-[14px] font-semibold" style={{ color: BODY }}>
            Closed ({closedCount}) <span className="font-normal">· answered, no thanks, out-of-office and bounces. Nothing to do.</span>
          </summary>
          <ul className="mt-2 space-y-1 text-[13.5px]" style={{ color: BODY }}>
            {closedContacts.map((c) => (
              <li key={c.id}>{c.fullName || c.firstName} · {c.status === "bounced" ? "bounced" : "no thanks"}</li>
            ))}
            {closedReplies.map((r) => (
              <li key={r.id}>{r.fullName || r.firstName} · {r.state === "answered" ? "answered" : r.state === "handled" ? "handled" : r.state === "not_fit" ? "not a fit" : "no thanks"} · {when(r.receivedAt)}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** One creator's reply: what they wrote, a draft answer you can edit, and a notes box to have it rewritten. */
function ReplyCard({ r, older, act }: { r: OutreachReply; older: number; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const k = KIND[r.kind];
  const [draft, setDraft] = useState(r.suggested ?? "");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const handle = r.instagram ? `@${r.instagram}` : r.tiktok ? `TikTok @${r.tiktok}` : r.email;
  const triedAuto = useRef(false);
  const write = async (auto = false) => {
    setBusy(true);
    setErr(null);
    try {
      const { data, error } = await sb().functions.invoke("outreach-reply-ai", {
        body: { firstName: r.firstName, replyText: r.excerpt, draft: draft.trim(), notes: notes.trim() },
      });
      if (error) throw error;
      if (!data?.text) throw new Error(data?.error || "No reply came back.");
      setDraft(String(data.text));
      setNotes("");
      if (auto) outreachReplyDraft(r.id, String(data.text)).catch(() => {}); // keep it so it is not rewritten on every visit
    } catch (e) {
      setErr("Couldn't write that one. Try again in a moment.");
      void e;
    } finally {
      setBusy(false);
    }
  };
  // Every reply gets a written answer without being asked: write one once when the card has none.
  useEffect(() => {
    if (!r.suggested && !triedAuto.current) {
      triedAuto.current = true;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      void write(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* the text is in the box to select by hand */
    }
  };
  return (
    <Card className="mt-3 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[16px] font-bold" style={{ color: INK }}>
          {r.fullName || r.firstName}
          <span className="ml-2 inline-block rounded-full px-2.5 py-0.5 align-middle text-[12px] font-semibold" style={{ color: k.color, background: k.bg }}>{k.label}</span>
        </p>
        <p className="text-[12.5px]" style={{ color: BODY }}>{handle} · {when(r.receivedAt)}</p>
      </div>
      <p className="mt-2.5 whitespace-pre-line rounded-xl px-3.5 py-3 text-[14.5px] leading-[1.55]" style={{ background: "#F4F7FC", color: INK }}>{r.excerpt}</p>
      {older > 0 && <p className="mt-1.5 text-[12.5px]" style={{ color: FAINT }}>{older} earlier message{older === 1 ? "" : "s"} from them also waiting</p>}
      <div className="mt-3 border-l-[3px] pl-3" style={{ borderColor: "#3F7FD6" }}>
        <p className="text-[11.5px] font-bold tracking-[0.04em]" style={{ color: BLUE }}>{draft ? "YOUR REPLY (EDIT IT IF YOU LIKE)" : "YOUR REPLY"}</p>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={Math.min(14, Math.max(4, draft.split("\n").length + 1))}
          placeholder="No ready-made reply for this one. Type your own, or add a note below and I'll write one."
          className="mt-1 w-full resize-y rounded-xl bg-white px-3 py-2.5 text-[14px] leading-[1.55] ring-1 ring-[#16233B]/[0.12] outline-none focus:ring-2 focus:ring-[#3F7FD6]"
          style={{ color: "#32425D" }}
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !busy && (notes.trim() || !draft.trim())) write(); }}
          placeholder={draft ? "Tell me what to change, like: shorter, mention the free month" : "Add a note on what to say (optional), then press Write"}
          className="min-w-[14rem] flex-1 rounded-full bg-white px-4 py-2 text-[13.5px] ring-1 ring-[#16233B]/[0.12] outline-none focus:ring-2 focus:ring-[#3F7FD6]"
          style={{ color: INK }}
        />
        <button type="button" onClick={() => write()} disabled={busy || (!!draft.trim() && !notes.trim())} className="rounded-full px-4 py-2 text-[13px] font-semibold disabled:opacity-50" style={{ background: "#E8F0FB", color: BLUE }}>
          {busy ? "Writing…" : draft.trim() ? "Rewrite" : "Write It"}
        </button>
      </div>
      {err && <p className="mt-1.5 text-[13px]" style={{ color: RED }}>{err}</p>}
      {r.state === "send_failed" && (
        <p className="mt-2 text-[13px]" style={{ color: RED }}>That one didn&apos;t send{r.sendError ? `: ${r.sendError}` : ""}. Fix it if you like and approve again.</p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => act(() => outreachReplyApprove(r.id, draft), `Approved. Your reply to ${r.firstName} sends within about 5 minutes.`)}
          disabled={busy || draft.trim().length < 5}
          className="rounded-full px-4 py-2 text-[13px] font-semibold text-white disabled:opacity-40"
          style={{ background: GREEN }}
        >
          Approve And Send
        </button>
        <button type="button" onClick={copy} disabled={!draft.trim()} className="rounded-full px-4 py-2 text-[13px] font-semibold" style={{ background: "#E8F0FB", color: BLUE }}>
          {copied ? "Copied" : "Copy Reply"}
        </button>
        <button type="button" onClick={() => act(() => outreachReplySet(r.id, "handled"), `Marked ${r.firstName} handled.`)} className="rounded-full px-4 py-2 text-[13px] font-semibold" style={{ background: "#E8F0FB", color: BLUE }}>
          Handled
        </button>
        <button type="button" onClick={() => act(() => outreachReplySet(r.id, "not_fit"), `Closed ${r.firstName}.`)} className="rounded-full px-4 py-2 text-[13px] font-semibold" style={{ background: "#F4F7FC", color: BODY }}>
          Not A Fit
        </button>
      </div>
    </Card>
  );
}

function handleLinks(c: OutreachContact) {
  const links: { label: string; href: string }[] = [];
  if (c.instagram) links.push({ label: `@${c.instagram}`, href: `https://www.instagram.com/${c.instagram}/` });
  if (c.tiktok) links.push({ label: `TikTok @${c.tiktok}`, href: `https://www.tiktok.com/@${c.tiktok}` });
  if (!links.length && c.website) links.push({ label: c.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""), href: c.website });
  return links;
}

function List({ title, note, rows, act, onEdit }: { title: string; note: string; rows: OutreachContact[]; act: (fn: () => Promise<unknown>, done?: string) => Promise<void>; onEdit: (c: OutreachContact) => void }) {
  return <Block block={0} title={title} note={note} rows={rows} act={act} onEdit={onEdit} />;
}

function Block({
  block,
  title,
  note,
  rows,
  act,
  onEdit,
}: {
  block: number;
  title?: string;
  note?: string;
  rows: OutreachContact[];
  act: (fn: () => Promise<unknown>, done?: string) => Promise<void>;
  onEdit: (c: OutreachContact) => void;
}) {
  const pending = rows.filter((c) => c.decision === "pending").length;
  const approved = rows.filter((c) => c.decision === "approve").length;
  const warmable = rows.filter((c) => c.warmPostUrl && c.decision !== "skip");
  const warmed = warmable.filter((c) => c.commentedAt).length;
  return (
    <section className="mt-8">
      {title !== undefined ? (
        title && (
          <h2 className="text-[19px] font-bold tracking-[-0.02em]" style={{ color: INK }}>
            {title}
            <span className="ml-2 text-[14px] font-medium" style={{ color: BODY }}>{rows.length}{note ? ` · ${note}` : ""}</span>
          </h2>
        )
      ) : (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[19px] font-bold tracking-[-0.02em]" style={{ color: INK }}>
          Block {block}
          <span className="ml-2 text-[14px] font-medium" style={{ color: BODY }}>
            {approved} of {rows.length} approved{pending ? `, ${pending} to review` : ""}
            {warmable.length > 0 && `, ${warmed} of ${warmable.length} warmed up`}
            {addedLabel(rows) && ` · ${addedLabel(rows)}`}
          </span>
        </h2>
        {pending > 0 && (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => act(() => outreachDecideBlock(block, "approve"), `Approved the rest of block ${block}.`)}
              className="rounded-full px-4 py-2 text-[14px] font-semibold text-white"
              style={{ background: GREEN }}
            >
              Approve All {pending}
            </button>
          </div>
        )}
      </div>
      )}
      <Card className="mt-3 divide-y divide-[#16233B]/[0.06]">
        {rows.map((c) => {
          const locked = c.sent.length > 0;
          return (
            <div key={c.id} className="flex flex-col gap-3 px-5 py-4 md:flex-row md:items-start md:gap-5">
              <div className="md:w-[15rem] md:shrink-0">
                <p className="text-[15px] font-semibold" style={{ color: INK }}>
                  {c.fullName || c.firstName}
                  <span className="ml-1.5 text-[12px] font-medium" style={{ color: FAINT }}>{c.currency}</span>
                </p>
                <p className="break-all text-[13px]" style={{ color: BODY }}>{c.email}</p>
                <div className="mt-0.5 flex flex-wrap gap-x-3 text-[13px] font-semibold">
                  {handleLinks(c).map((l) => (
                    <a key={l.href} href={l.href} target="_blank" rel="noreferrer" style={{ color: BLUE }}>
                      {l.label}
                    </a>
                  ))}
                </div>
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] leading-[1.55]" style={{ color: INK }}>{c.hook}</p>
                {!locked && (
                  <button type="button" onClick={() => onEdit(c)} className="mt-1 text-[13px] font-semibold" style={{ color: BLUE }}>
                    Edit Line
                  </button>
                )}
                {locked && (
                  <p className="mt-1 text-[12.5px]" style={{ color: FAINT }}>
                    {c.sent.map((s) => `Email ${s.step}: ${shortDate(s.ts)}`).join(" · ")}
                  </p>
                )}
                {c.warmPostUrl && c.decision !== "skip" && <WarmUp c={c} act={act} />}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2 md:w-[15rem] md:justify-end">
                <Pill s={statusOf(c)} />
                {!locked && (
                  <>
                    {c.decision !== "approve" && (
                      <button
                        type="button"
                        onClick={() => act(() => outreachDecide(c.id, "approve"))}
                        className="rounded-full px-3 py-1.5 text-[13px] font-semibold ring-1"
                        style={{ color: GREEN, ["--tw-ring-color" as string]: "#2E9E6A55" }}
                      >
                        Approve
                      </button>
                    )}
                    {c.decision !== "skip" && (
                      <button
                        type="button"
                        onClick={() => act(() => outreachDecide(c.id, "skip"))}
                        className="rounded-full px-3 py-1.5 text-[13px] font-semibold ring-1"
                        style={{ color: RED, ["--tw-ring-color" as string]: "#C2410C40" }}
                      >
                        Don&apos;t Send
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </Card>
    </section>
  );
}

function WarmUp({ c, act }: { c: OutreachContact; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const done = !!c.commentedAt;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(c.warmComment);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="mt-3 rounded-2xl px-3.5 py-3" style={{ background: done ? "#F1F8F4" : "#F5F8FD" }}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[12px] font-semibold uppercase tracking-[0.12em]" style={{ color: FAINT }}>Warm-Up</span>
        <a href={c.warmPostUrl} target="_blank" rel="noreferrer" className="text-[13px] font-semibold" style={{ color: BLUE }}>
          {c.warmPostUrl.includes("tiktok.com") ? "Open Latest TikTok ›" : "Open Latest Instagram Post ›"}
        </a>
        {c.warmAt && <span className="text-[12px]" style={{ color: FAINT }}>Pulled {isoDate(c.warmAt)}</span>}
      </div>
      {c.warmComment && (
        <p className="mt-1.5 text-[13.5px] leading-[1.5]" style={{ color: INK }}>
          &ldquo;{c.warmComment}&rdquo;
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {c.warmComment && (
          <button type="button" onClick={copy} className="rounded-full bg-white px-3 py-1 text-[12.5px] font-semibold ring-1 ring-[#16233B]/[0.1]" style={{ color: INK }}>
            {copied ? "Copied" : "Copy Comment"}
          </button>
        )}
        <button
          type="button"
          onClick={() => act(() => outreachCommented(c.id, !done))}
          className="rounded-full px-3 py-1 text-[12.5px] font-semibold"
          style={done ? { color: GREEN, background: "#E2F3EA" } : { color: "#FFFFFF", background: GREEN }}
        >
          {done ? "✓ Commented" : "Mark Commented"}
        </button>
      </div>
    </div>
  );
}

function Modal({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-[#0B1424]/40 p-4 sm:items-center" onClick={onClose}>
      <div className="w-full max-w-[34rem] rounded-3xl bg-white p-6" onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

function EditLine({ c, onClose, onSave }: { c: OutreachContact; onClose: () => void; onSave: (hook: string) => void }) {
  const [hook, setHook] = useState(c.hook);
  const ok = hook.trim().length >= 10 && hook.length <= 400;
  return (
    <Modal onClose={onClose}>
      <h2 className="text-[20px] font-bold tracking-[-0.02em]" style={{ color: INK }}>{c.firstName}&apos;s Line</h2>
      <p className="mt-1 text-[13.5px]" style={{ color: BODY }}>
        The one sentence that&apos;s different for each creator. Name one specific thing of theirs, then the overlap.
      </p>
      <textarea
        id="outreach-hook"
        value={hook}
        onChange={(e) => setHook(e.target.value)}
        rows={4}
        className="mt-3 w-full rounded-2xl bg-white px-4 py-3 text-[14.5px] leading-[1.55] ring-1 ring-[#16233B]/[0.12] outline-none focus:ring-2 focus:ring-[#6FA8FF]"
        style={{ color: INK }}
      />
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-full px-4 py-2 text-[14px] font-semibold" style={{ color: INK }}>
          Cancel
        </button>
        <button
          type="button"
          disabled={!ok}
          onClick={() => onSave(hook)}
          className="rounded-full px-4 py-2 text-[14px] font-semibold text-white disabled:opacity-40"
          style={{ background: INK }}
        >
          Save
        </button>
      </div>
    </Modal>
  );
}
