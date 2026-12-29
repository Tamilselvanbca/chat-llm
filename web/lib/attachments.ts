import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * Files attached to a single question.
 *
 * Distinct from ingestion on purpose. Indexing a file makes it retrievable for
 * every future question; attaching one means "read this now, for this". Mixing
 * them would mean a PDF someone dropped in to ask one question about starts
 * turning up in unrelated searches forever.
 */

export type Attachment =
  | {
      kind: 'image';
      name: string;
      /** A data: URL — the API accepts these directly. */
      dataUrl: string;
      bytes?: number;
    }
  | {
      kind: 'document';
      name: string;
      text: string;
      chars?: number;
    };

/** Azure rejects anything else, and a silent failure looks like a broken app. */
export const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 18 * 1024 * 1024;
const MAX_DOC_CHARS = 120_000;
const MAX_TOTAL_DOC_CHARS = 250_000;

export function isImageType(mime: string): boolean {
  return IMAGE_TYPES.has((mime || '').toLowerCase());
}

/**
 * Builds the user turn.
 *
 * Images ride as `image_url` parts on the message itself, since only the model
 * can read them. Document text goes in as plain text, clearly fenced and
 * labelled with its filename so the model can cite "in report.pdf you sent…"
 * rather than confusing it with retrieved material.
 */
export function buildUserMessage(
  question: string,
  attachments: Attachment[] | undefined,
): ChatCompletionMessageParam {
  const list = attachments ?? [];
  if (!list.length) return { role: 'user', content: question };

  const images = list
    .filter((a): a is Extract<Attachment, { kind: 'image' }> => a.kind === 'image')
    .filter((a) => a.dataUrl?.startsWith('data:'))
    .filter((a) => (a.bytes ?? 0) <= MAX_IMAGE_BYTES)
    .slice(0, MAX_IMAGES);

  const docs = list.filter(
    (a): a is Extract<Attachment, { kind: 'document' }> =>
      a.kind === 'document' && !!a.text?.trim(),
  );

  const parts: any[] = [];

  let budget = MAX_TOTAL_DOC_CHARS;
  for (const doc of docs) {
    if (budget <= 0) break;
    const slice = doc.text.slice(0, Math.min(MAX_DOC_CHARS, budget));
    budget -= slice.length;
    parts.push({
      type: 'text',
      text:
        `<attached_document name="${doc.name}">\n${slice}` +
        (slice.length < doc.text.length ? '\n…(truncated)' : '') +
        `\n</attached_document>`,
    });
  }

  if (images.length) {
    parts.push({
      type: 'text',
      text:
        images.length === 1
          ? `The user attached an image: ${images[0].name}`
          : `The user attached ${images.length} images: ${images
              .map((i) => i.name)
              .join(', ')}`,
    });
    for (const img of images) {
      parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    }
  }

  // The question goes last so it reads as the instruction about everything above.
  parts.push({ type: 'text', text: question });

  return { role: 'user', content: parts as any };
}

/** One line per attachment, for the stored transcript and the UI. */
export function describeAttachments(attachments: Attachment[] | undefined): string {
  const list = attachments ?? [];
  if (!list.length) return '';
  return list
    .map((a) =>
      a.kind === 'image'
        ? `🖼 ${a.name}`
        : `📄 ${a.name}${a.chars ? ` (${a.chars.toLocaleString()} chars)` : ''}`,
    )
    .join(' · ');
}
