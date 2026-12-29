'use client';

import React, { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy } from 'lucide-react';
import type { Citation } from '@/lib/types';

/**
 * Turns bare [1] markers in the model's text into interactive chips.
 *
 * Done as a text-node transform rather than a markdown plugin so it composes
 * with GFM tables and code blocks without fighting the AST — and so a [1]
 * inside a code fence is left alone.
 */
function withCitationChips(
  node: React.ReactNode,
  citations: Citation[],
  onCite: (c: Citation) => void,
): React.ReactNode {
  if (typeof node === 'string') {
    const parts = node.split(/(\[\d+\](?:\[\d+\])*)/g);
    if (parts.length === 1) return node;

    return parts.map((part, i) => {
      const nums = [...part.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
      if (!nums.length) return part;
      return (
        <React.Fragment key={i}>
          {nums.map((n) => {
            const cite = citations.find((c) => c.n === n);
            if (!cite) return <span key={n}>[{n}]</span>;
            return (
              <button
                key={n}
                className="citation-chip"
                title={`${cite.title}${cite.uri ? ` — ${cite.uri}` : ''}`}
                onClick={(e) => {
                  e.preventDefault();
                  onCite(cite);
                }}
              >
                {n}
              </button>
            );
          })}
        </React.Fragment>
      );
    });
  }

  if (Array.isArray(node)) {
    return node.map((child, i) => (
      <React.Fragment key={i}>
        {withCitationChips(child, citations, onCite)}
      </React.Fragment>
    ));
  }

  return node;
}

function CodeBlock({ children, ...props }: any) {
  const [copied, setCopied] = React.useState(false);
  const ref = React.useRef<HTMLPreElement>(null);

  const copy = async () => {
    const text = ref.current?.innerText ?? '';
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'absolute';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      console.error('Copy failed', e);
    }
  };

  return (
    <div className="group relative">
      <button
        onClick={copy}
        className="absolute right-2 top-2 z-10 rounded-md border border-border bg-elevated p-1.5 text-muted opacity-0 transition hover:text-fg group-hover:opacity-100"
        aria-label="Copy code"
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <pre ref={ref} {...props}>
        {children}
      </pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({
  content,
  citations = [],
  onCite = () => {},
}: {
  content: string;
  citations?: Citation[];
  onCite?: (c: Citation) => void;
}) {
  const wrap = (children: React.ReactNode) =>
    withCitationChips(children, citations, onCite);

  return (
    <div className="prose-tamil">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: true, ignoreMissing: true }]]}
        components={{
          p: ({ children }) => <p>{wrap(children)}</p>,
          li: ({ children }) => <li>{wrap(children)}</li>,
          td: ({ children }) => <td>{wrap(children)}</td>,
          th: ({ children }) => <th>{wrap(children)}</th>,
          h1: ({ children }) => <h1>{wrap(children)}</h1>,
          h2: ({ children }) => <h2>{wrap(children)}</h2>,
          h3: ({ children }) => <h3>{wrap(children)}</h3>,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
          pre: CodeBlock,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
