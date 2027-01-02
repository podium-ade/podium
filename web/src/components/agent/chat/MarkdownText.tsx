import { memo, useEffect, useState, type CSSProperties, type FC } from "react";
import {
  MarkdownTextPrimitive,
  unstable_memoizeMarkdownComponents as memoizeMarkdownComponents,
  useIsMarkdownCodeBlock,
  type CodeHeaderProps,
  type SyntaxHighlighterProps,
} from "@assistant-ui/react-markdown";
import { createHighlighterCore, type HighlighterCore } from "@shikijs/core";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { issueRefOfUrl } from "../../../lib/linearIssues";
import { LINEAR_REF_ATTR, rehypeLinearRefs } from "../../../lib/rehypeLinearRefs";
import { LinearIssueChip } from "./LinearIssueChip";
import { MENTION_ATTR, remarkMentions } from "../../../lib/remarkMentions";

/**
 * MarkdownText is one text part of a message, as GitHub-flavoured markdown.
 *
 * Agent text is untrusted. Agents write HTML inside their markdown too — a `<table>` with
 * cells that need line breaks, `<details>`, `<sub>` — so raw HTML is parsed (rehype-raw),
 * but only ever followed by rehype-sanitize, which keeps GitHub's allowlist less images:
 * structural and inline tags only, no `<script>`, `<style>`, `<iframe>`, `<img>` or event
 * handlers, no `style` attribute, and no URL but a web or mail one. An image would fetch
 * whatever the agent names the moment the page opens. rehype-raw must never run without it.
 * react-markdown's URL transform then drops any non-web scheme that remains.
 *
 * A Linear issue the text names — "EME-6", or a link to it — becomes a chip once the conductor
 * says the viewer may see it (LinearIssueChip). The identifiers are marked after sanitizing
 * (rehypeLinearRefs), and are plain text until then.
 *
 * A person the text mentions, `@[Name](mention:login)`, is drawn as `@Name` in a highlighted
 * span (remarkMentions) instead of as the link syntax it is stored as.
 *
 * smooth types out text that is still being written. Off, which it is unless asked for, the text
 * is drawn as it stands: the library would otherwise type a running message from its first letter.
 */
export const MarkdownText = memo(function MarkdownText({
  className,
  smooth = false,
}: {
  className?: string;
  smooth?: boolean;
}) {
  return (
    <MarkdownTextPrimitive
      smooth={smooth}
      remarkPlugins={[remarkGfm, remarkMentions]}
      rehypePlugins={rehypePlugins}
      className={cn("min-w-0 text-base leading-7 text-fg break-words", className)}
      components={components}
    />
  );
});

/** rehypePlugins parses raw HTML and then sanitizes it; the order is the safety. */
const sanitizeSchema = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((t) => t !== "img" && t !== "picture" && t !== "source"),
  // remarkMentions' span. The attribute carries no value an attacker could use: it only
  // switches the span's styling on.
  attributes: { ...defaultSchema.attributes, span: [...(defaultSchema.attributes?.span ?? []), "dataMention"] },
};
const rehypePlugins: NonNullable<Parameters<typeof MarkdownTextPrimitive>[0]["rehypePlugins"]> = [
  rehypeRaw,
  [rehypeSanitize, sanitizeSchema],
  rehypeLinearRefs,
];

/** COPIED_MS is how long the copy button stays in its confirmed state. */
const COPIED_MS = 1600;

const CodeHeader: FC<CodeHeaderProps> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(id);
  }, [copied]);
  const lines = code ? code.replace(/\n$/, "").split("\n").length : 0;
  return (
    <div className="mt-3 flex items-center justify-between gap-2 rounded-t-xl border border-b-0 border-border bg-panel py-1 pr-1 pl-3">
      <span className="flex min-w-0 items-center gap-2">
        {language && language !== "unknown" ? (
          <span className="font-mono text-2xs font-medium text-muted lowercase">{language}</span>
        ) : null}
        <span className="tabular text-2xs text-faint">
          {lines} {lines === 1 ? "line" : "lines"}
        </span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? "Copied" : "Copy code"}
        onClick={() => {
          if (!code) return;
          void navigator.clipboard?.writeText(code);
          setCopied(true);
        }}
      >
        {copied ? <Check className="text-ok" /> : <Copy />}
      </Button>
    </div>
  );
};

type Highlighter = HighlighterCore;

let highlighter: Promise<Highlighter> | undefined;

/**
 * loadHighlighter builds the one highlighter, on first use: the languages an agent actually
 * writes in, both themes, and the JavaScript regex engine — the full bundle is hundreds of
 * grammars and a WebAssembly engine, all of it embedded in the server binary.
 */
function loadHighlighter(): Promise<Highlighter> {
  highlighter ??= createHighlighterCore({
    themes: [import("@shikijs/themes/github-light"), import("@shikijs/themes/github-dark")],
    langs: [
      import("@shikijs/langs/bash"),
      import("@shikijs/langs/css"),
      import("@shikijs/langs/diff"),
      import("@shikijs/langs/docker"),
      import("@shikijs/langs/go"),
      import("@shikijs/langs/html"),
      import("@shikijs/langs/javascript"),
      import("@shikijs/langs/json"),
      import("@shikijs/langs/make"),
      import("@shikijs/langs/markdown"),
      import("@shikijs/langs/proto"),
      import("@shikijs/langs/python"),
      import("@shikijs/langs/rust"),
      import("@shikijs/langs/sql"),
      import("@shikijs/langs/toml"),
      import("@shikijs/langs/typescript"),
      import("@shikijs/langs/yaml"),
    ],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighter;
}

function useHighlighter(): Highlighter | undefined {
  const [h, setH] = useState<Highlighter>();
  useEffect(() => {
    let live = true;
    void loadHighlighter().then((loaded) => live && setH(loaded));
    return () => {
      live = false;
    };
  }, []);
  return h;
}

const CODE_CLASS =
  "chat-code overflow-x-auto rounded-b-xl border border-t-0 border-border bg-bg px-3 py-2.5 font-mono text-sm leading-relaxed";

/**
 * SyntaxHighlighter colours a fenced block. Tokens become React spans, never HTML, and each
 * carries both themes' colours: index.css picks one with the rest of the palette. A language
 * it does not know, and every block before the highlighter has loaded, is plain text.
 */
const SyntaxHighlighter: FC<SyntaxHighlighterProps> = ({ code, language }) => {
  const h = useHighlighter();
  const text = code.replace(/\n$/, "");
  const known = h?.getLoadedLanguages().includes(language);
  const lines = known
    ? h!.codeToTokens(text, {
        lang: language,
        themes: { light: "github-light", dark: "github-dark" },
        defaultColor: "dark",
      }).tokens
    : undefined;
  return (
    <pre className={CODE_CLASS}>
      <code>
        {lines
          ? lines.map((line, i) => (
              <span key={i}>
                {line.map((t, j) => (
                  <span key={j} style={t.htmlStyle as CSSProperties}>
                    {t.content}
                  </span>
                ))}
                {i < lines.length - 1 ? "\n" : null}
              </span>
            ))
          : text}
      </code>
    </pre>
  );
};

const components = memoizeMarkdownComponents({
  h1: ({ className, ...props }) => (
    <h1 className={cn("mt-5 mb-2 text-xl font-semibold tracking-tight first:mt-0", className)} {...props} />
  ),
  h2: ({ className, ...props }) => (
    <h2 className={cn("mt-5 mb-2 text-lg font-semibold tracking-tight first:mt-0", className)} {...props} />
  ),
  h3: ({ className, ...props }) => (
    <h3 className={cn("mt-4 mb-1.5 text-base font-semibold first:mt-0", className)} {...props} />
  ),
  h4: ({ className, ...props }) => (
    <h4 className={cn("mt-3 mb-1 text-base font-medium first:mt-0", className)} {...props} />
  ),
  p: ({ className, ...props }) => <p className={cn("my-3 first:mt-0 last:mb-0", className)} {...props} />,
  a: function Link({ className, ...props }) {
    const link = (
      <a
        className={cn("text-accent underline underline-offset-2 hover:opacity-80", className)}
        target="_blank"
        rel="noreferrer noopener"
        {...props}
      />
    );
    // A link to an issue in Linear is that issue's chip, when the viewer may see it.
    const issue = issueRefOfUrl(props.href);
    return issue ? <LinearIssueChip issueRef={issue}>{link}</LinearIssueChip> : link;
  },
  span: function Span(props) {
    if ((props as Record<string, unknown>)[MENTION_ATTR] !== undefined) {
      return (
        <span
          data-testid="chat-mention"
          className="rounded bg-accent/30 px-1 font-medium text-fg"
        >
          {props.children}
        </span>
      );
    }
    const issue = (props as Record<string, unknown>)[LINEAR_REF_ATTR];
    if (typeof issue === "string" && issue !== "") {
      return <LinearIssueChip issueRef={issue}>{props.children}</LinearIssueChip>;
    }
    return <span {...props} />;
  },
  blockquote: ({ className, ...props }) => (
    <blockquote className={cn("my-3 border-s-2 border-border ps-4 text-muted", className)} {...props} />
  ),
  ul: ({ className, ...props }) => (
    <ul className={cn("my-3 ms-5 list-disc marker:text-faint [&>li]:mt-1", className)} {...props} />
  ),
  ol: ({ className, ...props }) => (
    <ol className={cn("my-3 ms-5 list-decimal marker:text-faint [&>li]:mt-1", className)} {...props} />
  ),
  hr: ({ className, ...props }) => <hr className={cn("my-4 border-hairline", className)} {...props} />,
  table: ({ className, ...props }) => (
    <div className="my-3 overflow-x-auto rounded-lg border border-border">
      <table className={cn("w-full border-collapse text-sm", className)} {...props} />
    </div>
  ),
  thead: ({ className, ...props }) => <thead className={cn("bg-panel", className)} {...props} />,
  th: ({ className, ...props }) => (
    <th
      className={cn(
        "border-b border-border px-3 py-1.5 text-start font-medium text-fg [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  td: ({ className, ...props }) => (
    <td
      className={cn(
        "border-b border-hairline px-3 py-1.5 text-start align-top [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  tr: ({ className, ...props }) => <tr className={cn("last:[&>td]:border-b-0", className)} {...props} />,
  strong: ({ className, ...props }) => <strong className={cn("font-semibold", className)} {...props} />,
  pre: ({ className, ...props }) => (
    <pre
      className={cn(
        "overflow-x-auto rounded-b-xl border border-t-0 border-border bg-bg px-3 py-2.5 text-sm leading-relaxed",
        className,
      )}
      {...props}
    />
  ),
  code: function Code({ className, ...props }) {
    const block = useIsMarkdownCodeBlock();
    return (
      <code
        className={cn(!block && "rounded bg-raised px-1 font-mono text-[0.9em]", block && "font-mono", className)}
        {...props}
      />
    );
  },
  CodeHeader,
  SyntaxHighlighter,
});
