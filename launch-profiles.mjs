// Controller-owned Chromium launch commands.
//
// config/launch.json is a data table:
//   "browser.launch": { "<profile>": ["{{browser}}", "--headless=new", ...] }
// The JSON never contains functions. browser.mjs resolves the placeholders and
// passes the resulting argv array directly to spawn().
import { existsSync, readFileSync } from 'node:fs';

export const DEFAULT_LAUNCH_PROFILE = 'default';
export const LAUNCH_API = 'browser.launch';

function validateCommand(profile, command) {
  if (!Array.isArray(command) || command.length === 0
      || command.some((part) => typeof part !== 'string' || !part)) {
    throw new Error(`launch profile ${profile}: command must be a non-empty array of non-empty strings`);
  }
  return [...command];
}

export function loadLaunchProfiles(file) {
  if (!existsSync(file)) throw new Error(`launch config not found: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid launch config ${file}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`launch config ${file} must be a JSON object`);
  }
  const table = parsed[LAUNCH_API];
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    throw new Error(`launch config ${file}: ${LAUNCH_API} must be an object`);
  }
  const profiles = {};
  for (const [id, command] of Object.entries(table)) {
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(id)) throw new Error(`invalid launch profile id: ${id}`);
    profiles[id] = { label: id, command: validateCommand(id, command) };
  }
  const fallback = parsed.default || DEFAULT_LAUNCH_PROFILE;
  if (!Object.hasOwn(profiles, fallback)) throw new Error(`launch config ${file}: unknown default profile ${fallback}`);
  return { default: fallback, api: LAUNCH_API, profiles };
}

export function getLaunchProfile(profiles, id) {
  const resolved = String(id || profiles.default);
  if (!Object.hasOwn(profiles.profiles, resolved)) throw new Error(`unknown launch profile: ${resolved}`);
  return { id: resolved, ...profiles.profiles[resolved], command: [...profiles.profiles[resolved].command] };
}

export function listLaunchProfiles(profiles) {
  return Object.entries(profiles.profiles).map(([id, value]) => ({
    id, label: value.label, command: [...value.command], default: id === profiles.default,
  }));
}
