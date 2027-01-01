"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Icon } from "./icons";

const sections = [
  ["1", "News", "/", "News feed"],
  ["2", "Research", "/app", "Company research"],
  ["3", "Saved", "/#saved", "Saved"],
  ["4", "API", "/developers", "Feed API"],
  ["?", "Help", "/about", "How it works"],
] as const;
const ny = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
});
const date = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "2-digit",
  month: "short",
  year: "numeric",
});

function DeskClock() {
  const [now, setNow] = useState<Date>();
  useEffect(() => {
    let timer: number;
    function tick() {
      window.clearTimeout(timer);
      if (document.hidden) return;
      setNow(new Date());
      timer = window.setTimeout(tick, 1000 - (Date.now() % 1000));
    }
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return (
    <div className="desk-clock">
      <span>{now ? date.format(now) : ""}</span>
      <span>
        NY <b>{now ? ny.format(now) : "--:--"}</b>
      </span>
      <span>
        UTC <b>{now?.toISOString().slice(11, 19) ?? "--:--:--"}</b>
      </span>
    </div>
  );
}

export default function Header() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);

  useEffect(() => {
    const sync = () => setSaved(location.hash === "#saved");
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && open) {
        setOpen(false);
        button.current?.focus();
        return;
      }
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        document.querySelector("dialog[open]") ||
        (event.target instanceof HTMLElement &&
          event.target.closest("input,textarea,select,[contenteditable]"))
      )
        return;
      const section = sections.find(([key]) => key === event.key);
      if (!section) return;
      event.preventDefault();
      header.current?.querySelector<HTMLAnchorElement>('[data-key="' + section[0] + '"]')?.click();
    }
    function onOutside(event: Event) {
      if (open && !header.current?.contains(event.target as Node)) setOpen(false);
    }
    sync();
    window.addEventListener("hashchange", sync);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      window.removeEventListener("hashchange", sync);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [open]);
  return (
    <header className="site-header" ref={header}>
      <div className="shell">
        <a className="wordmark" href="/" aria-label="NewsBeat home">
          NewsBeat
        </a>
        <button
          ref={button}
          className="menu-toggle"
          aria-label="Navigation menu"
          aria-controls="primary"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "close" : "menu"} size={21} />
        </button>
        <nav
          id="primary"
          data-open={open}
          aria-label="Main navigation"
          onClick={() => setOpen(false)}
        >
          {sections.map(([key, name, href, full]) => {
            const active = path === "/" ? (saved ? key === "3" : key === "1") : path === href;
            return (
              <a
                key={key}
                href={key === "1" && path === "/" ? "/#" : href}
                data-key={key}
                aria-keyshortcuts={key}
                title={full + " (" + key + ")"}
                aria-label={full}
                aria-current={active ? "page" : undefined}
              >
                <kbd aria-hidden>{key}</kbd>
                {name}
              </a>
            );
          })}
          <a
            href="/playground"
            className="menu-lab"
            aria-current={path === "/playground" ? "page" : undefined}
          >
            Playground
          </a>
        </nav>
        <DeskClock />
        <a
          href="/#saved"
          aria-label="Saved"
          className="saved-mobile"
          aria-current={path === "/" && saved ? "page" : undefined}
        >
          <Icon name="bookmark" size={16} /> Saved
        </a>
      </div>
    </header>
  );
}
