export const COMPOSER_STATUS = "paste-composer.state";
export const COMPOSER_FOOTER_STATUS = "paste-composer.footer";

export type FooterItem = {
  id: string;
  text: string;
  level?: "warning" | "error";
  rawStatus?: string;
  runs?: { text: string }[];
};

type Selector = string | FooterItem;
type Footer = {
  footer: Selector[];
  footerRight: Selector[];
  context?: unknown;
  session?: unknown;
};

const CONTENT_START = new Set(["text_start", "thinking_start", "toolcall_start"]);
// Statuses are short labels. Bound untrusted extension text and duplicate selectors independently
// of history so a status cannot make the preview's ready record undeliverable.
const FOOTER_BUDGET = 64 * 1024;

export class RpcPreviewFooter {
  private layout: Footer = { footer: [], footerRight: [] };
  private statuses = new Map<string, string>();
  private speedReported = false;
  private fallback: FooterItem | undefined;
  private transientNotice: string | undefined;
  private turnStart: number | undefined;
  private firstContent: number | undefined;

  notice(text: string | undefined): void {
    this.transientNotice = text;
  }

  noticeText(): string | undefined { return this.transientNotice; }

  configure(raw: string): void {
    if (Buffer.byteLength(raw) > FOOTER_BUDGET) return;
    const value = JSON.parse(raw) as Footer;
    if (!Array.isArray(value.footer) || !Array.isArray(value.footerRight)) throw new Error("Invalid footer selections");
    this.layout = value;
  }

  status(key: string, value: string | undefined): void {
    if (key.startsWith("paste-composer.")) return;
    if (key === "tps") this.speedReported = true;
    if (!value || Buffer.byteLength(value) > FOOTER_BUDGET) this.statuses.delete(key);
    else this.statuses.set(key, value);
  }

  resetTiming(): void {
    this.fallback = undefined;
    this.endTurn();
  }

  beginTurn(now: number): void {
    this.turnStart = now;
    this.firstContent = undefined;
  }

  endTurn(): void {
    this.turnStart = undefined;
    this.firstContent = undefined;
  }

  content(type: string, now: number): void {
    if (this.turnStart !== undefined && this.firstContent === undefined && CONTENT_START.has(type)) {
      this.firstContent = now;
    }
  }

  reply(output: number | undefined, now: number): void {
    const start = this.turnStart, first = this.firstContent;
    this.endTurn();
    if (this.speedReported || start === undefined || !output || now <= start) return;
    const rate = `${Math.round(output * 1000 / (now - start))} t/s`;
    const ttft = first === undefined ? undefined : `${((first - start) / 1000).toFixed(1)}s`;
    this.fallback = {
      id: "status:tps",
      text: `eff ${rate}${ttft ? ` | ${ttft} ttft` : ""}`,
      runs: [{ text: "eff " }, { text: rate }, ...(ttft ? [{ text: " | " }, { text: ttft + " " }, { text: "ttft" }] : [])],
    };
  }

  snapshot() {
    const { footer, footerRight, context, session } = this.layout;
    const statuses = [...this.statuses].sort(([a], [b]) => a.localeCompare(b));
    let bytes = 0;
    const expand = (selectors: Selector[]): FooterItem[] => {
      const result: FooterItem[] = [];
      const add = (item: FooterItem) => {
        const size = Buffer.byteLength(JSON.stringify(item));
        if (bytes + size <= FOOTER_BUDGET) {
          result.push(item);
          bytes += size + 1;
        }
      };
      for (const selector of selectors) {
        if (typeof selector !== "string") {
          if (selector && typeof selector.id === "string" && typeof selector.text === "string") add(selector);
        } else if (selector === "statuses") {
          for (const [key, rawStatus] of statuses) add({ id: `status:${key}`, text: "", rawStatus });
        } else if (selector.startsWith("status:")) {
          const rawStatus = this.statuses.get(selector.slice(7));
          if (rawStatus !== undefined) add({ id: selector, text: "", rawStatus });
          else if (selector === "status:tps" && !this.speedReported && this.fallback) add(this.fallback);
        }
      }
      return result;
    };
    return { footer: this.transientNotice ? [{ id: "notice:info", text: this.transientNotice }] : expand(footer),
      footerRight: expand(footerRight), context, session };
  }
}
