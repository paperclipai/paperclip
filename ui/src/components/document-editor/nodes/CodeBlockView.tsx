import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Check, ChevronDown, Code2, Copy, Eye } from "lucide-react";
import { MermaidDiagramBlock } from "@/components/MermaidDiagramBlock";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTheme } from "@/context/ThemeContext";
import { useCopyAction } from "@/lib/use-copy-action";
import { useDocumentEditorEnvironment } from "../document-editor-context";
import { parseCsv } from "./csv";

const LANGUAGES = [
  ["", "Plain text"],
  ["bash", "Bash"],
  ["css", "CSS"],
  ["csv", "CSV table"],
  ["diff", "Diff"],
  ["go", "Go"],
  ["html", "HTML"],
  ["js", "JavaScript"],
  ["json", "JSON"],
  ["latex", "Formula (LaTeX)"],
  ["markdown", "Markdown"],
  ["mermaid", "Diagram (Mermaid)"],
  ["python", "Python"],
  ["rust", "Rust"],
  ["sql", "SQL"],
  ["ts", "TypeScript"],
  ["tsx", "TSX"],
  ["yaml", "YAML"],
] as const;

const PREVIEW_LANGUAGES = new Set(["mermaid", "latex", "math", "tex", "csv", "markdown", "md"]);

function FormulaPreview({ source }: { source: string }) {
  const query = useQuery({
    queryKey: ["document-formula", source],
    queryFn: async () => {
      const [{ default: katex }] = await Promise.all([import("katex"), import("katex/dist/katex.min.css")]);
      return katex.renderToString(source, { displayMode: true, throwOnError: false });
    },
    staleTime: Infinity,
  });
  if (query.isError) return <p className="text-xs text-destructive">The formula could not be shown.</p>;
  return <div className="overflow-x-auto py-2" dangerouslySetInnerHTML={{ __html: query.data ?? "" }} />;
}

function CsvPreview({ source }: { source: string }) {
  const [header = [], ...rows] = useMemo(() => parseCsv(source), [source]);
  return (
    <div className="overflow-x-auto">
      <table className="document-csv-table">
        <thead>
          <tr>{header.map((cell, index) => <th key={index}>{cell}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>{header.map((_, column) => <td key={column}>{row[column] ?? ""}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CodePreview({ language, source }: { language: string; source: string }) {
  const { theme } = useTheme();
  if (!source.trim()) return <p className="text-xs text-muted-foreground">Nothing to preview yet.</p>;
  if (language === "mermaid") return <MermaidDiagramBlock source={source} darkMode={theme === "dark"} />;
  if (language === "csv") return <CsvPreview source={source} />;
  if (language === "markdown" || language === "md") return <MarkdownBody>{source}</MarkdownBody>;
  return <FormulaPreview source={source} />;
}

export function CodeBlockView({ node, updateAttributes }: NodeViewProps) {
  const { isEditable } = useDocumentEditorEnvironment();
  const language = String(node.attrs.language ?? "");
  const hasPreview = PREVIEW_LANGUAGES.has(language);
  const [showsPreview, setShowsPreview] = useState(node.textContent.trim().length > 0);
  const isPreview = hasPreview && showsPreview;
  const { copy, status } = useCopyAction();
  const label = LANGUAGES.find(([value]) => value === language)?.[1] ?? language;
  const languageButton = (
    <Button type="button" variant="ghost" size="xs" disabled={!isEditable} className="text-muted-foreground disabled:opacity-100">
      {label}
      {isEditable ? <ChevronDown aria-hidden /> : null}
    </Button>
  );
  return (
    <NodeViewWrapper className="document-code-block" data-language={language || undefined}>
      <div className="document-code-header" contentEditable={false}>
        {isEditable ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild aria-label={`Language: ${label}`}>{languageButton}</DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
              <DropdownMenuRadioGroup
                value={language}
                onValueChange={(value) => updateAttributes({ language: value || null })}
              >
                {LANGUAGES.map(([value, name]) => (
                  <DropdownMenuRadioItem key={value} value={value}>{name}</DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : languageButton}
        <div className="flex items-center gap-1">
          {hasPreview ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={() => setShowsPreview((current) => !current)}
            >
              {isPreview ? <Code2 aria-hidden /> : <Eye aria-hidden />}
              {isPreview ? "Source" : "Preview"}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            aria-label={status === "copied" ? "Copied" : "Copy code"}
            title={status === "copied" ? "Copied" : "Copy code"}
            onClick={() => void copy(node.textContent)}
          >
            {status === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
          </Button>
        </div>
      </div>
      {isPreview ? (
        <div className="px-4 pb-4" contentEditable={false}>
          <CodePreview language={language} source={node.textContent} />
        </div>
      ) : null}
      <pre className={isPreview ? "hidden" : undefined} spellCheck={false}>
        <NodeViewContent<"code"> as="code" />
      </pre>
    </NodeViewWrapper>
  );
}
