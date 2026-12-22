import { z } from "zod";

/** Field readers for helpdesk answers, which use null, "" and missing for the same thing. */
export const id = z.union([z.number(), z.string().min(1)]).transform(String);
export const optionalId = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v) => (v == null || v === "" ? undefined : String(v)));
export const text = z.string().nullish().transform((s) => s ?? "");
export const optionalText = z.string().nullish().transform((s) => s || undefined);

/** For tools whose notes are HTML. Keeps text copied from a Core or a ticket from becoming markup. */
export function escapeHtml(plain: string): string {
  return plain.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br>");
}

/** A yes/no that some tools send as text. */
export const flag = z
  .union([z.boolean(), z.string()])
  .nullish()
  .transform((v) => v === true || v === "true");

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Readable text from a tool that stores messages as HTML. For reading only: this is not a sanitizer. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\b[^>]*>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&(?:#(\d{1,7})|([a-z]+));/gi, (all, code: string | undefined, name: string | undefined) =>
      code ? (Number(code) <= 0x10ffff ? String.fromCodePoint(Number(code)) : all) : (ENTITIES[name!.toLowerCase()] ?? all),
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
