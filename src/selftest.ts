// In-browser checks for card height animation and the scroll lock (open the board with ?selftest=anim,
// best on a seeded private board: `node tools/anim-test.mjs` prints the link). Each scenario samples
// every frame and checks:
//   - every animating card's height moves one way only (no bounce) and has no sudden jump (a snap),
//   - every card ends at its natural height,
//   - whatever is held (a hovered section, or the middle of the window) doesn't drift on screen,
//   - scrolling you do mid-animation sticks.
// Results go to a panel on the page, the console, and window.__animTest (for automation).

type Board = HTMLElement & Record<string, any>;
type Result = { name: string; pass: boolean; detail: string };

const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runAnimSelfTest(board: Board, ms: number) {
  const root = board.shadowRoot!;
  const cards = () => [...root.querySelectorAll<HTMLElement>('main article.card[id]:not(#card-starter)')];
  const shown = () => board.shownCards as { id: string }[];
  const settle = () => wait(ms + 400);
  const release = () => { // nothing hovered, locked or focused
    (root.activeElement as HTMLElement | null)?.blur();
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
  };
  const hover = (el: HTMLElement, part?: HTMLElement) => {
    const card = el.closest('article')!;
    card.dispatchEvent(new PointerEvent('pointerenter'));
    (part ?? el).dispatchEvent(new PointerEvent('pointermove', { bubbles: true, composed: true }));
  };
  const foldAll = async (on: boolean) => { board.setCollapsed(shown(), on); await settle(); };

  // Sample every frame for the animation's length (plus a little), measuring each card's height and the
  // screen position of `held` (an element that should stay put), optionally scrolling partway through.
  async function sample(held: () => HTMLElement | null, opts: { scrollAt?: number; scrollBy?: number } = {}) {
    const frames: { t: number; h: Map<string, number>; heldTop: number | null; y: number }[] = [];
    const t0 = performance.now();
    let scrolled = false;
    while (performance.now() - t0 < ms + 300) {
      const t = (await frame()) - t0;
      if (opts.scrollAt !== undefined && !scrolled && t > opts.scrollAt) {
        window.dispatchEvent(new WheelEvent('wheel', { deltaY: opts.scrollBy })); // it's you scrolling (see hold())
        scrollBy(0, opts.scrollBy!);
        scrolled = true;
      }
      const el = held();
      frames.push({ t, h: new Map(cards().map((c) => [c.id, c.getBoundingClientRect().height])), heldTop: el ? el.getBoundingClientRect().top : null, y: scrollY });
    }
    return frames;
  }

  function checkCards(frames: Awaited<ReturnType<typeof sample>>, label: string): string[] {
    const bad: string[] = [];
    const ids = [...frames[0]!.h.keys()];
    for (const id of ids) {
      const hs = frames.map((f) => f.h.get(id)).filter((h): h is number => h !== undefined);
      const total = hs.at(-1)! - hs[0]!;
      const natural = document.querySelector('topic-board')!.shadowRoot!.getElementById(id)?.getBoundingClientRect().height;
      if (natural !== undefined && Math.abs(natural - hs.at(-1)!) > 1) bad.push(`${label} ${id}: ends at ${hs.at(-1)!.toFixed(1)}, natural ${natural.toFixed(1)}`);
      if (Math.abs(total) < 2) continue;
      const dir = Math.sign(total);
      let maxStep = 0;
      for (let i = 1; i < hs.length; i++) {
        const d = hs[i]! - hs[i - 1]!;
        if (d * dir < -0.6) bad.push(`${label} ${id}: bounced (${hs[i - 1]!.toFixed(1)} → ${hs[i]!.toFixed(1)})`);
        maxStep = Math.max(maxStep, Math.abs(d));
      }
      // An eased animation moves a share of its distance per frame (most at the start: up to what ~50ms of an
      // ease-out covers, allowing for a dropped frame or two); a snap moves nearly all of it at once.
      const allowed = 1 - (1 - Math.min(1, 50 / ms)) ** 3 + 0.05;
      if (maxStep > Math.max(8, Math.abs(total) * allowed)) bad.push(`${label} ${id}: snapped ${maxStep.toFixed(1)}px of ${Math.abs(total).toFixed(1)}px in one frame`);
    }
    return bad;
  }
  function drift(frames: Awaited<ReturnType<typeof sample>>, label: string, expectShift = 0): string[] {
    const tops = frames.map((f) => f.heldTop).filter((t): t is number => t !== null);
    if (!tops.length) return [`${label}: nothing held to measure`];
    const worst = Math.max(...tops.map((t) => Math.abs(t - tops[0]!)));
    if (expectShift) {
      const end = tops.at(-1)! - tops[0]!;
      return Math.abs(end - expectShift) > 3 ? [`${label}: held item ended ${end.toFixed(1)}px off (expected ${expectShift}px from your scroll)`] : [];
    }
    return worst > 1.5 ? [`${label}: held item drifted ${worst.toFixed(1)}px`] : [];
  }

  const results: Result[] = [];
  const record = (name: string, problems: string[]) => {
    results.push({ name, pass: !problems.length, detail: problems.join('; ') || 'ok' });
  };

  // What the board is holding right now (its anchor: a part of a card, or the card): the thing that must not drift.
  const heldNow = () => {
    const a = board.anchor as { id: string; key?: string } | undefined;
    const card = a && root.getElementById(`card-${a.id}`);
    return card ? (a!.key ? card.querySelector<HTMLElement>(`[data-sec="${CSS.escape(a!.key)}"]`) ?? card : card) : null;
  };
  // The card that sits at the middle of the window (what the page holds when nothing is focused).
  const midCard = () => {
    const y = innerHeight / 2;
    let best: HTMLElement | null = null, d = Infinity;
    for (const c of cards()) {
      const r = c.getBoundingClientRect();
      const dist = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      if (dist < d) { d = dist; best = c; }
    }
    return best;
  };

  await foldAll(false);
  release();
  scrollTo(0, Math.max(0, (document.documentElement.scrollHeight - innerHeight) / 2));
  await wait(300);

  // 1. Collapse all, nothing focused (the page holds the card at the middle of the window: watch its title).
  {
    const held = midCard();
    const p = sample(() => held?.querySelector<HTMLElement>('.head') ?? null);
    board.setCollapsed(shown(), true);
    const f = await p;
    record('collapse all (nothing focused)', [...checkCards(f, 'collapse'), ...drift(f, 'collapse')]);
    await wait(300);
  }
  // 2. Expand all, nothing focused.
  {
    release();
    const held = midCard();
    const p = sample(() => held?.querySelector<HTMLElement>('.head') ?? null);
    board.setCollapsed(shown(), false);
    const f = await p;
    record('expand all (nothing focused)', [...checkCards(f, 'expand'), ...drift(f, 'expand')]);
    await wait(300);
  }
  // 3. Collapse all, then expand all, with a card's title held under the mouse.
  {
    const target = cards()[Math.floor(cards().length / 2)]!;
    target.scrollIntoView({ block: 'center' });
    await wait(200);
    const head = target.querySelector<HTMLElement>('.head')!;
    hover(target, head);
    await wait(100);
    let p = sample(() => target.querySelector('.head'));
    board.setCollapsed(shown(), true);
    let f = await p;
    record('collapse all (title held)', [...checkCards(f, 'collapse'), ...drift(f, 'collapse')]);
    await wait(300);
    hover(target, target.querySelector<HTMLElement>('.head')!);
    p = sample(() => target.querySelector('.head'));
    board.setCollapsed(shown(), false);
    f = await p;
    record('expand all (title held)', [...checkCards(f, 'expand'), ...drift(f, 'expand')]);
    await wait(300);
  }
  // 4. A card above the held one unfolds.
  {
    const list = cards();
    const above = list[1]!, held = list[Math.min(list.length - 1, 3)]!;
    board.setCollapsed([{ id: above.id.slice(5) }], true);
    await settle();
    held.scrollIntoView({ block: 'center' });
    await wait(200);
    hover(held, held.querySelector<HTMLElement>('.head')!);
    await wait(100);
    const p = sample(() => held.querySelector('.head'));
    board.setCollapsed([{ id: above.id.slice(5) }], false);
    const f = await p;
    record('a card above the held one unfolds', [...checkCards(f, 'unfold above'), ...drift(f, 'unfold above')]);
    await wait(300);
  }
  // 5. Scrolling during an animation sticks.
  {
    release();
    board.setCollapsed(shown(), true);
    await settle();
    scrollTo(0, 0);
    await wait(200);
    let held: HTMLElement | null = null;
    const p = sample(() => (held ??= heldNow()), { scrollAt: ms * 0.4, scrollBy: 120 });
    board.setCollapsed(shown(), false);
    const f = await p;
    record('your scroll during an animation sticks', drift(f, 'scroll', -120));
    await wait(300);
  }

  // 6. Starting a card from the new-topic box: the new card's reply bar is visible and doesn't move.
  {
    release();
    scrollTo(0, 0);
    await wait(200);
    const agents = Object.keys(board.state.agents ?? {});
    if (agents.length) {
      board.starterAgent = agents[0];
      await board.updateComplete;
      const starter = root.getElementById('card-starter')!;
      const ta = starter.querySelector('textarea')!;
      ta.focus();
      ta.value = 'anim test: a new card';
      const startBottom = starter.querySelector('form.reply')!.getBoundingClientRect().bottom;
      const before = new Set(cards().map((c) => c.id));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
      const problems: string[] = [];
      const t0 = performance.now();
      let seen = 0;
      const hs: number[] = [];
      while (performance.now() - t0 < ms + 1000) {
        await frame();
        const card = cards().find((c) => !before.has(c.id));
        const form = card?.querySelector('form.reply');
        if (!card || !form) continue;
        seen++;
        const f = form.getBoundingClientRect(), c = card.getBoundingClientRect();
        hs.push(c.height);
        if (f.bottom > c.bottom + 0.5 || f.top < c.top - 0.5) { problems.push(`reply bar outside its card (clipped) at ${Math.round(performance.now() - t0)}ms`); break; }
        if (Math.abs(f.bottom - startBottom) > 1.5) { problems.push(`reply bar moved ${(f.bottom - startBottom).toFixed(1)}px`); break; }
      }
      if (!seen) problems.push('the new card never appeared');
      // Its growth eases all the way: no jump at the end (a target measured short, then corrected).
      const total = Math.abs(hs.at(-1)! - hs[0]!), allowed = 1 - (1 - Math.min(1, 50 / ms)) ** 3 + 0.05;
      for (let i = 1; i < hs.length; i++) {
        const d = Math.abs(hs[i]! - hs[i - 1]!);
        if (d > Math.max(8, total * allowed)) { problems.push(`new card's height snapped ${d.toFixed(1)}px in one frame`); break; }
      }
      record('starting a card keeps its reply bar visible and still', problems);
    }
  }

  await foldAll(false);
  const passed = results.filter((r) => r.pass).length;
  // A real mouse resting over the page counts as hovering (below the last card the page holds that card's
  // bottom, and so on), so the "nothing focused" and held checks drift by hundreds of pixels, on main as much
  // as anywhere. Say so rather than leave it looking like a regression.
  const mouseOverPage = document.documentElement.matches(':hover');
  (window as any).__animTest = { done: true, passed, total: results.length, results, mouseOverPage };
  console.log(`[anim-test] ${passed}/${results.length} passed`, results);
  if (mouseOverPage) console.warn('[anim-test] the mouse was over the page: failures may be from it; run again with the mouse off the page');
  const panel = document.createElement('pre');
  panel.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:9999;max-width:520px;white-space:pre-wrap;font:12px/1.4 ui-monospace,monospace;padding:10px 12px;border-radius:8px;background:#000c;color:#fff';
  panel.textContent = `anim test: ${passed}/${results.length} passed\n` + (mouseOverPage ? 'The mouse was over the page, which counts as hovering: move it off the page and run again.\n' : '') + results.map((r) => `${r.pass ? '✓' : '✗'} ${r.name}${r.pass ? '' : `\n    ${r.detail}`}`).join('\n');
  document.body.append(panel);
}
