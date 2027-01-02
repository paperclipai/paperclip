import { createContext, useContext, type ReactNode } from "react";
import type { To } from "react-router-dom";
import { Link } from "@/lib/router";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { cn } from "@/lib/utils";
import { ArtifactFront } from "./ArtifactFront";
import { ArtifactStack } from "./ArtifactStack";
import { displayNameOf, sourceLabel, type ArtifactSubject } from "./kinds";
import { MiddleTruncate } from "./MiddleTruncate";
import { countLabel, updatedLabel } from "./when";

export type ArtifactTileLayout = "grid" | "compact";

const LayoutContext = createContext<ArtifactTileLayout>("grid");

export function ArtifactTaskPill({ identifier }: { identifier: string }) {
  return (
    <Link
      to={createIssueDetailPath(encodeURIComponent(identifier))}
      issueQuicklookSide="top"
      issueQuicklookAlign="center"
      data-artifact-pill
      data-testid="artifact-v1-task-pill"
      className="artifact-pill pointer-events-auto relative z-10 shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-xs font-normal leading-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring"
    >
      {sourceLabel(identifier)}
    </Link>
  );
}

function Facts({ facts }: { facts: string[] }) {
  return (
    <span className="flex items-center gap-1 text-xs leading-4 text-muted-foreground">
      {facts.map((fact, i) => (
        <span key={fact} className="whitespace-nowrap">
          {i > 0 ? <span className="mr-1">·</span> : null}
          {fact}
        </span>
      ))}
    </span>
  );
}

/**
 * One cell of the Artifacts page grid: a 254px frame holding the artifact or
 * stack, then the caption — title, the task's identifier in a pill, and a
 * line of facts. From the mock: 20px side margins, 20px between frame and
 * caption, 12px between the title and the pill row. The artwork stands on
 * the frame's bottom edge, so the space from artwork to title is the same in
 * every cell. The cell is a fixed 370px tall whether the title takes one line
 * or two (its most before truncating), so the hover fill is the same size in
 * every cell. The pill is Paper Mono regular with 12px of side padding.
 */
export function ArtifactCaption({ title, identifier, facts, fileName = false }: { title: string; identifier?: string | null; facts: string[]; fileName?: boolean }) {
  const compact = useContext(LayoutContext) === "compact";
  return (
    <div className={cn("pointer-events-none flex w-full flex-col items-center", compact ? "gap-2" : "gap-3")}>
      {fileName ? (
        <MiddleTruncate text={title} lines={2} testId="artifact-v1-tile-name" className={cn("w-full text-center font-medium text-foreground", compact ? "text-sm leading-5" : "text-base leading-5")} />
      ) : (
        <p className={cn("line-clamp-2 w-full break-words text-center font-medium leading-5 text-foreground", compact ? "text-sm" : "text-base")} title={title}>
          {title}
        </p>
      )}
      {compact ? (
        <>
          {identifier ? <ArtifactTaskPill identifier={identifier} /> : null}
          <Facts facts={facts} />
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
          {identifier ? <ArtifactTaskPill identifier={identifier} /> : null}
          <Facts facts={facts} />
        </div>
      )}
    </div>
  );
}

const TILE =
  "artifact-tile relative flex h-(--artifact-tile-h) w-full flex-col items-center rounded-(--artifact-tile-radius) transition-colors hover:bg-(--artifact-tile-hover) has-[[data-artifact-tile-control]:focus-visible]:bg-(--artifact-tile-hover) has-[[data-artifact-tile-control]:focus-visible]:ring-2 has-[[data-artifact-tile-control]:focus-visible]:ring-ring";
const CONTROL = "absolute inset-0 rounded-(--artifact-tile-radius) outline-none";

/** The cell: a link when it has somewhere to go, a button otherwise. text-left keeps a sheet's title from centring. */
export function ArtifactTile({ label, to, onClick, children, caption, testId }: { label: string; to?: To; onClick?: () => void; children: ReactNode; caption: ReactNode; testId?: string }) {
  const compact = useContext(LayoutContext) === "compact";
  return (
    <li data-testid={testId} className={cn(TILE, compact ? "gap-4 px-3" : "gap-5 px-5")}>
      {to ? (
        // design-allow(card-pattern): navigation <Link> cell, as ArtifactGroupCard; Card renders a div and would break anchor semantics.
        <Link to={to} disableIssueQuicklook aria-label={label} data-artifact-tile-control data-testid={testId ? `${testId}-open` : undefined} className={CONTROL} />
      ) : (
        <button type="button" aria-label={label} onClick={onClick} data-artifact-tile-control data-testid={testId ? `${testId}-open` : undefined} className={CONTROL} />
      )}
      <div className="pointer-events-none flex h-(--artifact-frame-h) w-full shrink-0 items-end justify-center">
        <div className="flex items-end justify-center" style={{ zoom: "var(--artifact-art-zoom)" }}>
          {children}
        </div>
      </div>
      {caption}
    </li>
  );
}

export interface StackTileProps {
  identifier: string;
  title: string;
  count: number;
  updatedAt: string;
  /** The newest artifact, shown as the first page. */
  front: ArtifactSubject;
  to?: To;
  onClick?: () => void;
  now?: Date;
}

/** A task with several artifacts: its newest one on top of a stack, the task's title underneath. */
export function ArtifactStackTile({ identifier, title, count, updatedAt, front, to, onClick, now }: StackTileProps) {
  const compact = useContext(LayoutContext) === "compact";
  const when = updatedLabel(updatedAt, now);
  return (
    <ArtifactTile label={`Open ${identifier} ${title}, ${countLabel(count)}`} to={to} onClick={onClick} testId="artifact-v1-stack-tile" caption={<ArtifactCaption title={title} identifier={identifier} facts={[countLabel(count), compact ? when : `Updated ${when}`]} />}>
      <ArtifactStack front={front} />
    </ArtifactTile>
  );
}

/** One artifact on its own: its file name (or title) underneath. */
export function ArtifactSingleTile({ subject, to, onClick, now }: { subject: ArtifactSubject; to?: To; onClick?: () => void; now?: Date }) {
  const compact = useContext(LayoutContext) === "compact";
  const name = displayNameOf(subject);
  const when = subject.updatedAt ? (compact ? updatedLabel(subject.updatedAt, now) : `Updated ${updatedLabel(subject.updatedAt, now)}`) : null;
  const facts = [subject.stateLabel, when].filter((fact): fact is string => Boolean(fact));
  return (
    <ArtifactTile label={`Open ${name}`} to={to} onClick={onClick} testId="artifact-v1-single-tile" caption={<ArtifactCaption title={name} fileName identifier={subject.taskIdentifier} facts={facts} />}>
      <ArtifactFront subject={subject} />
    </ArtifactTile>
  );
}

/** The grid: cells 28px apart in both directions, columns at least 330px wide (or panel-scaled in side panels). */
export function ArtifactTileGrid({
  children,
  layout = "grid",
  surface = "page",
  testId = "artifact-v1-grid",
}: {
  children: ReactNode;
  layout?: ArtifactTileLayout;
  surface?: "page" | "panel";
  testId?: string;
}) {
  return (
    <LayoutContext.Provider value={layout}>
      <ul
        data-testid={testId}
        data-artifact-layout={layout}
        data-artifact-surface={surface}
        className={cn(
          "grid grid-cols-(--artifact-grid)",
          surface === "panel"
            ? layout === "compact" ? "gap-3" : "gap-4"
            : layout === "compact" ? "gap-5" : "gap-7",
        )}
      >
        {children}
      </ul>
    </LayoutContext.Provider>
  );
}
