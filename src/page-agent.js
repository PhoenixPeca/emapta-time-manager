// The robot's eyes and finger inside a page. Passed to page.evaluate(), so it must stay
// self-contained (no imports, no references to anything outside the function).
//
// It finds things the way a screen reader does: by role (button, text box, checkbox, dialog)
// and accessible name (aria-label, associated label, or visible text). It never looks at CSS
// classes, element ids, colours or styles, and it walks into open shadow roots, so markup
// refactors and restyles on Emapta's side don't change what it sees. Framework-specific hooks
// (`engine`) are only hints with a generic fallback.
//
// Commands: ready, focusSignal, scan, text, shift, dialog, press, editorValue, tapField.

import { pagePatterns, site } from './site.js';

/** Arguments every command needs: the site's text patterns and engine hints. */
export const agentArgs = (cmd, extra = {}) => ({ cmd, patterns: pagePatterns(), engine: site.engine, ...extra });

/** Run a page-agent command in `page`. */
export const agent = (page, cmd, extra) => page.evaluate(pageAgent, agentArgs(cmd, extra));

export function pageAgent(arg) {
  const { cmd, patterns = {}, engine = {} } = arg;
  const re = (src) => (src ? new RegExp(src, 'i') : null);
  const P = Object.fromEntries(Object.entries(patterns).map(([k, v]) => [k, re(v)]));
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'HEAD', 'META', 'LINK', 'CANVAS', 'svg', 'SVG', 'PATH']);
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const sel = (e, list) =>
    (list || []).some((s) => {
      try {
        return e.matches(s);
      } catch {
        return false;
      }
    });

  // Every element, including those inside open shadow roots, in document order.
  const everything = () => {
    const out = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return out;
  };
  const deepActive = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  };

  const roleOf = (e) => {
    const explicit = (e.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase();
    if (explicit) return explicit;
    switch (e.tagName) {
      case 'BUTTON':
        return 'button';
      case 'A':
        return e.hasAttribute('href') ? 'link' : '';
      case 'TEXTAREA':
        return 'textbox';
      case 'SELECT':
        return 'combobox';
      case 'DIALOG':
        return e.open ? 'dialog' : '';
      case 'INPUT': {
        const t = (e.type || 'text').toLowerCase();
        if (t === 'hidden') return '';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
        return 'textbox';
      }
      default:
        return e.getAttribute('contenteditable') === 'true' ? 'textbox' : '';
    }
  };

  // Rendered = the element has layout boxes. Anything hidden with display:none (or inside such an
  // element) has none: e.g. MyEmapta's page ships a "Something went wrong" fallback that stays
  // display:none unless the app crashes. Its text must never count as being on the page.
  // (Zero-size but rendered nodes, which Flutter uses, still count.)
  const rendered = (e) => e.getClientRects().length > 0;

  // Visible text of a subtree, with a space between pieces; an aria-label stands for its subtree.
  const deepText = (e) => {
    const parts = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) {
          const t = c.textContent.trim();
          if (t) parts.push(t);
        } else if (c.nodeType === 1 && !SKIP.has(c.tagName) && rendered(c)) {
          const al = c.getAttribute('aria-label');
          if (al && al.trim()) parts.push(al.trim());
          else walk(c);
          if (c.shadowRoot) walk(c.shadowRoot);
        }
      }
    };
    walk(e);
    if (e.shadowRoot) walk(e.shadowRoot);
    return clean(parts.join(' '));
  };

  // The accessible name, roughly as a screen reader computes it.
  const nameOf = (e) => {
    if (!e) return '';
    const al = e.getAttribute('aria-label');
    if (al && al.trim()) return clean(al);
    const by = e.getAttribute('aria-labelledby');
    if (by) {
      const t = clean(by.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '));
      if (t) return t;
    }
    if (e.labels && e.labels.length) {
      const t = clean([...e.labels].map((l) => l.textContent).join(' '));
      if (t) return t;
    }
    if (e.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(e.type)) return clean(e.value);
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName)) {
      const t = deepText(e);
      if (t) return t;
    }
    return clean(e.getAttribute('title') || e.getAttribute('placeholder') || e.getAttribute('alt') || '');
  };

  // A field's label: its own name, else the nearest named ancestor (frameworks often label the
  // wrapper rather than the input).
  const fieldLabel = (e) => {
    const own = nameOf(e);
    if (own) return own;
    let p = e.parentElement;
    for (let i = 0; p && i < 4; i++, p = p.parentElement) {
      const al = p.getAttribute('aria-label');
      if (al && al.trim()) return clean(al);
    }
    return '';
  };

  // On screen = has a size. (Not aria-hidden checks: a framework may hide its paint layer from
  // screen readers while the semantics we read sit elsewhere; size alone has proven reliable.)
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const box = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, top: r.y, w: r.width, h: r.height };
  };
  const BUTTONISH = ['button', 'link', 'menuitem', 'tab'];
  const isButton = (e) => BUTTONISH.includes(roleOf(e));
  const isEditor = (e) => sel(e, engine.editor);

  // Turn on the framework's accessibility layer if it waits to be asked (Flutter does).
  const isSwitch = (e) => sel(e, engine.a11ySwitch) || (P.a11ySwitch && roleOf(e) === 'button' && P.a11ySwitch.test(nameOf(e)));
  const enable = () => {
    const sw = everything().find(isSwitch);
    if (sw) sw.click();
  };

  // DOM-order text of the page: every aria-label and every piece of text that is rendered, once.
  const pageText = () => {
    const parts = [];
    for (const e of everything()) {
      if (SKIP.has(e.tagName) || !rendered(e)) continue;
      const al = e.getAttribute('aria-label');
      if (al && al.trim()) parts.push(al.trim());
      for (const c of e.childNodes) if (c.nodeType === 3 && c.textContent.trim()) parts.push(c.textContent.trim());
      if (['INPUT', 'TEXTAREA'].includes(e.tagName) && e.getAttribute('placeholder')) parts.push(e.getAttribute('placeholder'));
    }
    return clean(parts.join(' '));
  };

  const buttonsMatching = (rx) => everything().filter((e) => isButton(e) && visible(e) && rx.test(nameOf(e)));

  switch (cmd) {
    case 'ready': {
      // Started: the framework's root is there, or the page shows any control or text.
      const els = everything();
      if (els.some((e) => sel(e, engine.ready))) return true;
      return els.some((e) => !SKIP.has(e.tagName) && visible(e) && (roleOf(e) || [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())));
    }

    case 'focusSignal': {
      // A text field has taken keyboard focus (Flutter: its hidden editor exists).
      if (everything().some(isEditor)) return true;
      const a = deepActive();
      return Boolean(a && a !== document.body && roleOf(a) === 'textbox');
    }

    case 'scan': {
      enable();
      // The accessibility switch is plumbing, not part of the page: leave it out.
      const els = everything().filter((e) => !SKIP.has(e.tagName) && !isSwitch(e));
      const buttons = [];
      const fields = [];
      const checks = [];
      for (const e of els) {
        const role = roleOf(e);
        if (!role || !visible(e)) continue;
        if (BUTTONISH.includes(role)) buttons.push({ text: nameOf(e), role, ...box(e) });
        else if ((role === 'textbox' || role === 'searchbox') && !isEditor(e)) {
          const label = fieldLabel(e);
          const password = (e.type || '').toLowerCase() === 'password' || Boolean(P.passwordField && P.passwordField.test(label));
          fields.push({ type: password ? 'password' : 'text', label, ...box(e) });
        } else if (role === 'checkbox' || role === 'switch') {
          checks.push({ text: nameOf(e), checked: e.getAttribute('aria-checked') === 'true' || e.checked === true, ...box(e) });
        }
      }
      // One field per place on screen: a framework may mirror a field into a second input.
      const unique = [];
      for (const f of fields) {
        const twin = unique.find((u) => Math.abs(u.x - f.x) < 6 && Math.abs(u.y - f.y) < 6);
        if (!twin) unique.push(f);
        else if (!twin.label && f.label) Object.assign(twin, f);
      }
      // Leaf text: named elements that contain no other named element.
      const named = els.filter((e) => visible(e) && ((e.getAttribute('aria-label') || '').trim() || [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())));
      const set = new Set(named);
      const parents = new Set();
      for (const e of named) for (let p = e.parentElement; p; p = p.parentElement) if (set.has(p)) parents.add(p);
      const texts = named.filter((e) => !parents.has(e)).map(nameOf).filter(Boolean);
      const all = [...texts, ...unique.map((f) => f.label), ...buttons.map((b) => b.text)].filter(Boolean).join(' · ');
      return { url: location.href, texts, buttons, fields: unique, checks, all };
    }

    case 'text':
      enable();
      return pageText();

    case 'shift': {
      // The My Shift card: the smallest block whose text shows both an IN and an OUT time,
      // preferring one titled like the card. Its buttons: any button named Clock-In / Clock-Out.
      enable();
      // Inside the clock windows the card has no times, only a prompt and a big button; then
      // `summary` is the smallest block titled like the card that holds more than its title.
      const blocks = [];
      const titled = [];
      for (const e of everything()) {
        if (SKIP.has(e.tagName) || e === document.body || e === document.documentElement || !rendered(e)) continue;
        const t = nameOf(e);
        if (!t || t.length >= 600) continue;
        if (P.shiftIn.test(t) && P.shiftOut.test(t)) blocks.push(t);
        if (P.shiftCard && P.shiftCard.test(t) && t.replace(P.shiftCard, '').trim()) titled.push(t);
      }
      const smallest = (list) => list.sort((a, b) => a.length - b.length)[0] || null;
      const card = smallest(blocks.filter((t) => P.shiftCard && P.shiftCard.test(t))) || smallest(blocks);
      const summary = card || smallest(titled);
      const either = new RegExp(`(?:${patterns.clockInButton})|(?:${patterns.clockOutButton})`, 'i');
      const buttons = buttonsMatching(either).map((e) => ({ text: nameOf(e), ...box(e) }));
      return { card, summary, buttons };
    }

    case 'dialog': {
      const d = everything().find((e) => ['dialog', 'alertdialog'].includes(roleOf(e)) && visible(e));
      if (!d) return null;
      const inside = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (isButton(el)) inside.push(nameOf(el));
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(d);
      // The dialog's label and its content: Flutter may label every dialog just "Alert", with
      // the real message ("Clocking In... Please do not reload") inside it.
      const label = nameOf(d);
      const parts = [];
      const read = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) {
            if (c.textContent.trim()) parts.push(c.textContent.trim());
          } else if (c.nodeType === 1 && !SKIP.has(c.tagName) && rendered(c) && !isButton(c)) {
            const al = c.getAttribute('aria-label');
            if (al && al.trim()) parts.push(al.trim());
            else read(c);
            if (c.shadowRoot) read(c.shadowRoot);
          }
        }
      };
      read(d);
      const content = clean(parts.join(' '));
      const text = !content || label === content || label.includes(content) ? label : content.includes(label) ? content : `${label} ${content}`;
      return { text, buttons: inside };
    }

    case 'press': {
      // Click the one visible button whose name matches. Two or none: click nothing.
      const matches = buttonsMatching(new RegExp(arg.pattern, 'i'));
      if (matches.length !== 1) return { ok: false, count: matches.length };
      const target = matches[0];
      const text = nameOf(target);
      target.click();
      return { ok: true, text };
    }

    case 'editorValue': {
      // What the focused text field holds (to check typing went in).
      const a = deepActive();
      if (a && a !== document.body && 'value' in a) return a.value;
      const ed = everything().find(isEditor);
      return ed ? ed.value : null;
    }

    case 'tapField': {
      // Tap the text field nearest a point: its framework node if it has one, else the field.
      let best = null;
      let bestD = Infinity;
      for (const e of everything()) {
        if (roleOf(e) !== 'textbox' || isEditor(e) || !visible(e)) continue;
        const b = box(e);
        const d = Math.hypot(b.x - arg.x, b.y - arg.y);
        if (d < bestD) [best, bestD] = [e, d];
      }
      if (!best) return false;
      let target = best;
      for (let p = best; p; p = p.parentElement) {
        if (sel(p, engine.tapTarget)) {
          target = p;
          break;
        }
      }
      target.click();
      return true;
    }

    default:
      throw new Error(`Unknown page-agent command "${cmd}"`);
  }
}
