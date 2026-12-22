import type { LegalBlock, LegalInline } from "@/lib/legalMarkup";

const linkClass = "font-medium text-ink underline underline-offset-4 decoration-line-strong hover:decoration-ink";

/** Inline runs of a custom legal page. React escapes every string; hrefs were checked by safeLegalHref. */
function Inline({ content }: { content: LegalInline[] }) {
  return (
    <>
      {content.map((part, index) => {
        if (part.type === "strong") return <strong key={index} className="font-semibold text-ink">{part.text}</strong>;
        if (part.type === "link") {
          const external = /^https?:/i.test(part.href);
          return (
            <a key={index} href={part.href} className={linkClass} rel={external ? "noopener noreferrer nofollow" : undefined}>
              {part.text}
            </a>
          );
        }
        return part.text;
      })}
    </>
  );
}

/**
 * Renders parsed legal-page blocks (lib/legalMarkup.ts). Used by the public
 * pages and the super-admin preview, so both show the same output. It never
 * renders HTML from the text.
 */
export function LegalBlocks({ blocks }: { blocks: LegalBlock[] }) {
  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === "subheading") return <h3 key={index} className="pt-2 text-h4 text-ink">{block.text}</h3>;
        if (block.type === "list") {
          const List = block.ordered ? "ol" : "ul";
          return (
            <List key={index} className={`${block.ordered ? "list-decimal" : "list-disc"} flex flex-col gap-1.5 pl-6 text-body text-ink-secondary marker:text-ink-muted`}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}><Inline content={item} /></li>
              ))}
            </List>
          );
        }
        return <p key={index} className="text-body text-ink-secondary"><Inline content={block.content} /></p>;
      })}
    </>
  );
}
