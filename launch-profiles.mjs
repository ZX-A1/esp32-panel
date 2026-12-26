// Controller-owned Chromium launch profiles.
//
// A profile id is the only thing an ESP/session may select. Raw Chromium
// arguments remain a PC-side configuration surface.
import { existsSync, readFileSync } from 'node:fs';

export const DEFAULT_LAUNCH_PROFILE = 'default';

export function loadLaunchProfiles(file) {
  if (!existsSync(file)) {
    return { default: DEFAULT_LAUNCH_PROFILE, profiles: { [DEFAULT_LAUNCH_PROFILE]: { label: 'Default', args: [] } } };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid launch config ${file}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`launch config ${file} must be a JSON object`);
  }
  // Backward compatibility: the old single suffix_args form is the default profile.
  if (!parsed.profiles && Array.isArray(parsed.suffix_args)) {
    return {
      default: DEFAULT_LAUNCH_PROFILE,
      profiles: { [DEFAULT_LAUNCH_PROFILE]: { label: 'Default', args: parsed.suffix_args } },
    };
  }
  if (!parsed.profiles || typeof parsed.profiles !== 'object' || Array.isArray(parsed.profiles)) {
    throw new Error(`launch config ${file}: profiles must be an object`);
  }
  const profiles = {};
  for (const [id, value] of Object.entries(parsed.profiles)) {
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(id)) throw new Error(`invalid launch profile id: ${id}`);
    const args = value && value.args !== undefined ? value.args : [];
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || !arg)) {
      throw new Error(`launch profile ${id}: args must be an array of non-empty strings`);
    }
    profiles[id] = {
      label: String(value?.label || id),
      args: [...args],
    };
  }
  const fallback = parsed.default || DEFAULT_LAUNCH_PROFILE;
  if (!Object.hasOwn(profiles, fallback)) throw new Error(`launch config ${file}: unknown default profile ${fallback}`);
  return { default: fallback, profiles };
}

export function getLaunchProfile(profiles, id) {
  const resolved = String(id || profiles.default);
  if (!Object.hasOwn(profiles.profiles, resolved)) throw new Error(`unknown launch profile: ${resolved}`);
  return { id: resolved, ...profiles.profiles[resolved] };
}

export function listLaunchProfiles(profiles) {
  return Object.entries(profiles.profiles).map(([id, value]) => ({
    id, label: value.label, args: [...value.args], default: id === profiles.default,
  }));
}
