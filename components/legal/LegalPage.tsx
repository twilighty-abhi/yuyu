import { ThemedImage } from "@/components/ui/themed-image";
import type { LegalBlock, LegalRichSection } from "@/lib/legalMarkup";
import { LegalBlocks } from "./LegalBlocks";
import { LegalToc } from "./LegalToc";

/** One paragraph, or several in order. */
export type LegalSection = { id: string; title: string; body: string | string[] };

/** What a legal page shows: the built-in sections, or an operator's own text (with an optional intro and no notice). */
export type LegalPageContent = { updated: string; notice?: string; intro?: LegalBlock[]; sections: Array<LegalSection | LegalRichSection> };

// The title block's bottom rule runs edge to edge (Figma 126:3275) while the page
// sits in the 1160px column; a border-image outset paints it without adding scroll.
const fullBleedRule = { borderImage: "linear-gradient(var(--yy-border), var(--yy-border)) 0 0 1 0 / 0 0 1px 0 / 0 100vmax" };

/** Shared Privacy / Terms layout (Figma "Privacy page — desktop" 126:3231, "Terms page — desktop" 126:3390). */
export function LegalPage({ title, updated, notice, intro, sections }: { current?: "privacy" | "terms"; title: string } & LegalPageContent) {
  return (
    <div className="flex flex-col pb-2 sm:pb-12">
      <header style={fullBleedRule} className="flex flex-col items-start gap-4 border-b border-line pb-10 sm:pt-6">
        <p className="text-overline text-ink-muted">Legal</p>
        <h1 className="text-display-m text-ink">{title}</h1>
        <p className="text-body-ui text-ink-muted">Last updated {updated}</p>
        {notice ? (
          <div role="note" className="flex max-w-[836px] items-start gap-3.5 rounded-[16px] bg-warning-bg px-5 py-4 text-warning-fg">
            <ThemedImage src="/landing/legal-icon-alert.svg" darkSrc="/landing/legal-icon-alert-dark.svg" width={20} height={20} className="mt-0.5 size-5" />
            <p className="text-body-ui">{notice}</p>
          </div>
        ) : null}
      </header>

      <div className="grid grid-cols-1 gap-10 pt-12 md:grid-cols-[minmax(0,260px)_minmax(0,760px)] md:gap-14 lg:gap-20">
        <LegalToc sections={sections.map(({ id, title: sectionTitle }) => ({ id, title: sectionTitle }))} />
        <div className="flex min-w-0 flex-col gap-10">
          {intro && intro.length > 0 ? (
            <div className="flex flex-col gap-3">
              <LegalBlocks blocks={intro} />
            </div>
          ) : null}
          {sections.map((section) => (
            <section key={section.id} id={section.id} aria-labelledby={`${section.id}-title`} className="flex scroll-mt-[100px] flex-col gap-3">
              <h2 id={`${section.id}-title`} className="text-h3 text-ink">{section.title}</h2>
              {"blocks" in section ? (
                <LegalBlocks blocks={section.blocks} />
              ) : (
                (Array.isArray(section.body) ? section.body : [section.body]).map((paragraph, index) => (
                  <p key={`${index}:${paragraph}`} className="text-body text-ink-secondary">{paragraph}</p>
                ))
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
