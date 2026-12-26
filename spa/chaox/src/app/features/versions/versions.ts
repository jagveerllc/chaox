import type { DataFile, SimulationDetail, SimulationVersion } from '@/api/types';

/** What can be compared: a version (by id), or the code in the editor while it differs from the saved draft. */
export type CompareSide = string;
/** The side that stands for the editor's unsaved code. */
export const EDITOR_SIDE: CompareSide = 'editor';

/** A data file that differs between two versions. */
export interface DataFileChange {
  name: string;
  change: 'added' | 'removed' | 'changed';
}

/** The versions, newest first. */
export function newestFirst(versions: readonly SimulationVersion[]): SimulationVersion[] {
  return [...versions].sort((a, b) => b.versionNumber - a.versionNumber);
}

/** The published versions, newest first: neither the draft nor private checkpoints. */
export function published(versions: readonly SimulationVersion[]): SimulationVersion[] {
  return newestFirst(versions).filter((v) => v.isPublished);
}

/** The newest published version, or null when none is. */
export function latestPublished(versions: readonly SimulationVersion[]): SimulationVersion | null {
  return published(versions)[0] ?? null;
}

/** Everyone can open the simulation: it is public and has a published version. */
export function openToEveryone(simulation: Pick<SimulationDetail, 'isPublic' | 'versions'>) {
  return simulation.isPublic && latestPublished(simulation.versions) !== null;
}

/** Who can open a simulation, in the Publish and Share dialogs. */
export const AUDIENCES = [
  { id: 'workspace', label: 'Only this workspace' },
  { id: 'everyone', label: 'Everyone' },
] as const;

/** The version just before `version` among `versions` (the highest number below its), or null. */
export function previousVersion(
  versions: readonly SimulationVersion[],
  version: SimulationVersion
): SimulationVersion | null {
  return newestFirst(versions).find((v) => v.versionNumber < version.versionNumber) ?? null;
}

/**
 * What a version's Changes view compares at first: the version before it with it; for the first version, it with the
 * editor's unsaved code (when there is some), else with the next version. Null sides when there is nothing else.
 */
export function defaultComparison(
  versions: readonly SimulationVersion[],
  version: SimulationVersion,
  editorUnsaved: boolean
): { from: CompareSide; to: CompareSide } | null {
  const previous = previousVersion(versions, version);
  if (previous) return { from: previous.id, to: version.id };
  if (editorUnsaved) return { from: version.id, to: EDITOR_SIDE };
  const next = [...versions]
    .sort((a, b) => a.versionNumber - b.versionNumber)
    .find((v) => v.versionNumber > version.versionNumber);
  return next ? { from: version.id, to: next.id } : null;
}

/** "v3", with "(draft)" for the editable version. */
export function versionLabel(version: SimulationVersion): string {
  return `v${version.versionNumber}${version.isPublished ? '' : version.isLocked ? ' (private checkpoint)' : ' (draft)'}`;
}

/**
 * How the data files differ from `before` to `after`, by name and content (sha256), in name order; null when either
 * side's files aren't known (servers before data files, or the editor's side, which has the draft's).
 */
export function dataFileChanges(
  before: readonly DataFile[] | undefined,
  after: readonly DataFile[] | undefined
): DataFileChange[] | null {
  if (!before || !after) return null;
  const old = new Map(before.map((f) => [f.name, f.sha256]));
  const now = new Map(after.map((f) => [f.name, f.sha256]));
  const names = [...new Set([...old.keys(), ...now.keys()])].sort();
  const changes: DataFileChange[] = [];
  for (const name of names) {
    if (!old.has(name)) changes.push({ name, change: 'added' });
    else if (!now.has(name)) changes.push({ name, change: 'removed' });
    else if (old.get(name) !== now.get(name)) changes.push({ name, change: 'changed' });
  }
  return changes;
}

/** One line on data file changes: "Data files: cities.csv added, roads.csv changed." */
export function dataFileChangesText(changes: readonly DataFileChange[]): string {
  if (changes.length === 0) return 'Data files: the same.';
  return `Data files: ${changes.map((c) => `${c.name} ${c.change}`).join(', ')}.`;
}
