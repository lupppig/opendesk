import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import { presetFor, SMTP_PRESETS, SmtpPresets } from "./smtpPresets";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mailkube = SMTP_PRESETS.find((p) => p.id === "mailkube")!;

describe("presetFor", () => {
  it("picks Mailkube by host, whatever the case and padding", () => {
    for (const host of ["smtp.mailkube.com", "SMTP.MAILKUBE.COM", "  smtp.mailkube.com "]) {
      expect(presetFor(host)?.id).toBe("mailkube");
    }
  });

  it("matches the host exactly", () => {
    for (const host of ["smtp.mailkube.com.example.net", "mailkube.com", "", undefined]) {
      expect(presetFor(host)).toBeNull();
    }
  });

  it("keeps the other matches", () => {
    expect(presetFor("smtp.eu.mailgun.org")?.id).toBe("mailgun");
    expect(presetFor("email-smtp.eu-west-1.amazonaws.com")?.id).toBe("ses");
    expect(presetFor("smtp.resend.com")?.id).toBe("resend");
    expect(presetFor("smtp.example.com")).toBeNull();
  });
});

describe("SMTP_PRESETS", () => {
  it("fills Mailkube's server and leaves the username to the user", () => {
    expect(mailkube).toEqual({ id: "mailkube", name: "Mailkube", host: "smtp.mailkube.com", port: 587, tls: "starttls", username: null });
  });

  it("lists each service once, on a port that agrees with its security", () => {
    for (const key of ["id", "name", "host"] as const) {
      const values = SMTP_PRESETS.map((p) => p[key]);
      expect(new Set(values).size).toBe(values.length);
    }
    for (const p of SMTP_PRESETS) {
      expect([465, 587]).toContain(p.port);
      expect(p.tls).toBe(p.port === 465 ? "tls" : "starttls");
    }
  });
});

describe("SmtpPresets", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const render = (server: string | undefined, onPick = vi.fn()) =>
    act(async () => root.render(<SmtpPresets host={server} onPick={onPick} />));
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];

  it("renders one button per preset, in order, and hands the picked preset to onPick", async () => {
    const onPick = vi.fn();
    await render(undefined, onPick);
    expect(buttons().map((b) => b.textContent)).toEqual(SMTP_PRESETS.map((p) => p.name));
    await act(async () => buttons().find((b) => b.textContent === "Mailkube")!.click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(mailkube);
  });

  it("presses the matching button and shows its hint", async () => {
    await render("smtp.mailkube.com");
    expect(buttons().map((b) => b.getAttribute("aria-pressed"))).toEqual(SMTP_PRESETS.map((p) => String(p.id === "mailkube")));
    const hint = host.querySelector("p")?.textContent;
    expect(hint).toBe(i18n.t("smtpPresets.hint.mailkube", { ns: "settingsChannels" }));
    expect(hint).toContain("SMTP credential");
  });

  it("presses nothing and shows no hint for another server or none", async () => {
    for (const server of ["smtp.example.com", undefined]) {
      await render(server);
      expect(buttons().every((b) => b.getAttribute("aria-pressed") === "false")).toBe(true);
      expect(host.querySelector("p")).toBeNull();
    }
  });
});
