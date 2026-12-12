import { type AboutBlock, type AboutPage, withCols } from '@/infra/about-blocks';
import type { AvatarInUse, AvatarPick } from '@/infra/avatar-pick';
import type { ChatLine, ChatMode } from '@/infra/atoms/chat-atoms';
import { type ChatAudio, peaksQuery } from '@/infra/chat-audio';
import type { ChatVideo } from '@/infra/chat-video';
import type { CallMark } from '@/infra/dm-call';
import type { Emote, GroupEmote } from '@/infra/emotes';
import type { Slugged } from '@/infra/group-slug-map';
import { learnSlugs } from '@/infra/group-slugs';
import type { LinkEmbed } from '@/infra/link-embed';
import type { Mascot } from '@/infra/mascot';
import type { NotificationKind, Presence, PresenceChoice } from '@/infra/frames';
import { report } from '@/infra/report';
import type { DmNotice, SealedState } from '@/infra/shield/dm-logic';
import type { DmWire } from '@/infra/shield/envelope';
import type { SealedMedia } from '@/infra/shield/inner';
import type { Socials } from '@/infra/socials';
import type { Reaction } from '@/shared-components/reaction-list';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data: unknown = null
  ) {
    super(message);
  }
}

export interface LiveStream {
  name: string;
  bio: string;
  since: string | null;
  verified: boolean;
  avatar: number | null;
  thumbs?: number[];
  viewers: number | null;
  badge?: GroupBadge | null;
}

interface OAuthVerified {
  oauth_verified?: boolean;
}

export interface Streamer extends OAuthVerified {
  name: string;
  bio: string;
  verified: boolean;
  avatar: number | null;
  thumbs?: number[];
  offline?: number | null;
  offline_note?: string;
  socials?: Socials;
  about?: string;
  welcome_on?: boolean;
  welcome?: string;
  presence: Presence;
  followers?: number;
  following?: boolean;
  follows_you?: boolean;
  last_live?: string | null;
  joined_at?: string | null;
  badge?: GroupBadge | null;
}

export interface DmLine {
  id: number;
  from: string;
  text: string;
  at: number;
  images: string[];
  video?: ChatVideo | null;
  audio?: ChatAudio;
  reply?: DmReply | null;
  mentions?: string[];
  reactions?: Reaction[];
  call?: CallMark | null;
  embed?: LinkEmbed | null;
  kind?: 'mascot';
  mascot?: string;
  sealed?: unknown;
  notice?: DmNotice | null;
  lock?: SealedState;
  skew?: boolean;
  sealedMedia?: SealedMedia;
  embedHidden?: boolean;
}

export interface DmShield {
  on: boolean;
  by: string | null;
  at: number | null;
  pending?: DmShieldPending | null;
  optin?: boolean;
}

export interface DmShieldPending {
  by: string;
  at: number;
}

export interface DmKeys {
  me: string | null;
  them: ShieldKey | null;
}

export interface DmCallAnswer {
  id: string;
  server: string;
  channel: string;
  state: 'ringing' | 'accepted';
  peer: string;
  ring: number;
}

export interface DmReply {
  id: number;
  from?: string;
  text?: string;
  avatar?: number | null;
  images?: number;
  video?: boolean;
  audio?: boolean;
  gone?: boolean;
}

export interface DmThread {
  id: string;
  name: string;
  verified: boolean;
  avatar: number | null;
  bio: string;
  live: boolean;
  presence: Presence;
  last: DmLine;
  unread: number;
  shield_on?: boolean;
}

export interface Notification {
  id: number;
  kind: NotificationKind;
  name: string;
  actor: string;
  verified: boolean;
  avatar: number | null;
  at: number;
  read: boolean;
  text: string;
  session: number | null;
  room?: string | null;
  badge?: GroupBadge | null;
  sealed?: boolean;
}

export function roomOf(n: { kind: NotificationKind; room?: string | null }): { server: string; channel: string } | null {
  if ((n.kind !== 'chat' && n.kind !== 'mention') || !n.room) return null;
  const slash = n.room.indexOf('/');
  if (slash <= 0 || slash === n.room.length - 1) return null;
  return { server: n.room.slice(0, slash), channel: n.room.slice(slash + 1) };
}

export interface NotifySettings {
  live: boolean;
  follow: boolean;
  dm: boolean;
  chat: boolean;
  mention: boolean;
}

export interface Followed extends OAuthVerified {
  name: string;
  verified: boolean;
  avatar: number | null;
  bio: string;
  live: boolean;
  presence: Presence;
  followed_at: string;
  mutual?: boolean;
}

export interface Person extends OAuthVerified {
  name: string;
  verified: boolean;
  avatar: number | null;
  bio: string;
  presence: Presence;
  following: boolean;
}

export interface Recent extends OAuthVerified {
  name: string;
  verified: boolean;
  avatar: number | null;
  bio: string;
  presence: Presence;
  following: boolean;
  ended_at: string;
  followers: number;
}

export interface SearchHit extends OAuthVerified {
  name: string;
  verified: boolean;
  avatar: number | null;
  bio: string;
  live: boolean;
  presence: Presence;
  following: boolean;
}

export const SEARCH_LIMIT = 20;

export interface Mention extends OAuthVerified {
  name: string;
  verified: boolean;
  avatar: number | null;
}
export const SEARCH_ANYWHERE_FROM = 3;

export function cleanSearch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
}

export function nameMatches(name: string, q: string): boolean {
  return q.length < SEARCH_ANYWHERE_FROM ? name.startsWith(q) : name.includes(q);
}

export interface DemoModel {
  id: string;
  name: string;
  author: string;
  licence: string;
  vrm: string;
  bytes: number;
  v: string;
  thumb: boolean;
}

export interface GroupBadge {
  name: string;
  badge: string;
  color: string;
  icon?: number | null;
  about?: string | null;
  members?: number | null;
  banner?: number | null;
  title?: string | null;
  text_color?: string | null;
}

export interface Group extends GroupBadge {
  slug?: string;
  about: string;
  made_by: string | null;
  members: number;
  mine: boolean;
  public?: boolean;
  title?: string | null;
  tag?: number | null;
  automatic: boolean;
  primary?: boolean;
  favorite?: boolean;
}

export interface NewGroup {
  name: string;
  badge: string;
  color: string;
  text_color?: string | null;
  about: string;
  public?: boolean;
}

export interface Channel {
  name: string;
  about: string;
  home?: boolean;
  can_delete: boolean;
  can_edit?: boolean;
  made_by?: string | null;
  cooldown?: number;
  kind?: ChannelKind;
  user_limit?: number;
  uid?: string;
}

export type ChannelKind = 'text' | 'voice';

export const isVoice = (channel: { kind?: string }): boolean => channel.kind === 'voice';

export const homeChannel = (channels: Channel[] | undefined): string => (channels ?? []).find((c) => c.home)?.name ?? 'general';

export const canEditChannel = (channel: Channel): boolean => channel.can_edit ?? channel.can_delete;

export interface VoiceMember {
  name: string;
  uid: string;
  since: number;
  muted?: boolean;
  avatar?: number | null;
}

export interface VoiceGrant {
  url: string;
  grant: string;
  ttl: number;
}

export const CHANNEL_CAP = 20;

export const VOICE_CHANNEL_CAP = 4;

export interface Server {
  name: string;
  slug?: string;
  badge: string;
  color: string;
  text_color?: string | null;
  about: string;
  members: number;
  mine: boolean;
  owner?: boolean;
  public?: boolean;
  title?: string | null;
  tag?: number | null;
  icon?: number | null;
  banner?: number | null;
  can_channels?: boolean;
  joined_at?: number | null;
  created_at?: number;
  favorite?: boolean;
  live?: string[];
  channels: Channel[];
  muted?: string[];
}

export interface RolePerms {
  appearance: boolean;
  roles: boolean;
  channels: boolean;
  kick: boolean;
  ban: boolean;
  emotes?: boolean;
}

export interface GroupRole {
  id: string;
  name: string;
  color: string;
  perms: RolePerms;
  channels?: string[];
  cooldown?: number;
}

export interface RoleBody {
  name: string;
  color: string;
  perms: RolePerms;
  channels: string[];
  cooldown: number;
}

export interface GroupRoom {
  name: string;
  slug?: string;
  badge: string;
  color: string;
  text_color?: string | null;
  about: string;
  members: number;
  mine: boolean;
  favorite?: boolean;
  owner: boolean;
  owner_role?: string;
  admin?: boolean;
  public?: boolean;
  adult?: boolean;
  adult_locked?: boolean;
  title?: string | null;
  tab_title?: string | null;
  renamed_at?: number | null;
  tag?: number | null;
  member_order?: string;
  icon: number | null;
  banner: number | null;
  perms: RolePerms;
  roles: GroupRole[];
  channels?: Channel[];
  muted?: string[];
  pins?: Record<string, string[]>;
  live?: string[];
  voice?: Record<string, VoiceMember[]>;
  roster?: GroupMember[] | null;
  roster_next?: string | null;
  holders?: Record<string, string[]> | null;
  bans?: GroupBan[] | null;
  shield?: GroupShield | null;
  join?: { pending: boolean } | null;
}

export interface GroupShield {
  id: string;
  epoch: number;
  rotate_since: number | string | null;
  keeper: boolean;
  keepers: string[];
  pending_count: number;
}

export type PinnedLine = ChatLine & { pinned_by: string | null; pinned_at: number };

export interface GroupMember {
  name: string;
  owner: boolean;
  avatar?: number | null;
  joined?: number;
  roles: { id: string; name: string; color: string }[];
  timeout?: number | null;
}

export type MemberLine = ChatLine & { channel: string };

export interface GroupBan {
  name: string;
  reason: string;
}

export interface GroupTimeout {
  name: string;
  avatar: number | null;
  until: number;
  reason: string;
  by: string | null;
  member: boolean;
}

function learnedAll<T extends Slugged>(list: T[]): T[] {
  learnSlugs(list);
  return list;
}

function learnedOne<T extends Slugged>(one: T): T {
  learnSlugs([one]);
  return one;
}

function learnedExplore(found: Explore): Explore {
  learnSlugs(found.yours);
  learnSlugs(found.discover);
  return found;
}

export function groupWords(group: { name: string; title?: string | null; tag?: number | null }): { title: string; tag: string | null } {
  const title = group.title && group.title.length > 0 ? group.title : group.name;
  const tag = group.tag == null ? null : String(group.tag).padStart(4, '0');
  return { title, tag };
}

export function groupMatches(group: { name: string; badge: string; about: string; title?: string | null; tag?: number | null }, query: string): boolean {
  if (!query) return true;
  const { title, tag } = groupWords(group);
  const named = tag ? `${title} #${tag} ${title}#${tag}` : title;
  return `${named} ${group.name} ${group.badge} ${group.about}`.toLowerCase().includes(query);
}

export function groupImage(name: string, kind: 'icon' | 'banner', version?: number | null): string | null {
  if (version == null) return null;
  return `/api/groups/${encodeURIComponent(name)}/${kind}?v=${version}`;
}

const BANNER_WIDTHS = [640, 1280, 1920] as const;
const BANNER_FULL_WIDTH = 2560;

export function groupBanner(name: string, version: number | null | undefined, cut: 'wide' | 'square'): { src: string; srcSet: string } | null {
  const full = groupImage(name, 'banner', version);
  if (!full) return null;
  if (cut === 'square') {
    return { src: `${full}&sq=320`, srcSet: `${full}&sq=320 1x, ${full}&sq=640 2x` };
  }
  const sized = BANNER_WIDTHS.map((w) => `${full}&w=${w} ${w}w`);
  return { src: `${full}&w=${BANNER_WIDTHS[1]}`, srcSet: [...sized, `${full} ${BANNER_FULL_WIDTH}w`].join(', ') };
}

export interface Explore {
  yours: Server[];
  discover: Server[];
  groups_per_owner?: number;
}

export function mayMakeGroup(found: Explore): boolean {
  const owned = found.yours.filter((server) => server.owner === true).length;
  return owned < (found.groups_per_owner ?? 1);
}

export interface Grant {
  url: string;
  session: number;
  token: number;
}

export interface WatchGrant extends OAuthVerified {
  url: string;
  name?: string;
  bio: string;
  live: boolean;
  verified: boolean;
  avatar: number | null;
  presence: Presence;
  offline?: number | null;
  offline_note?: string;
  socials?: Socials;
  about?: string;
  welcome_on?: boolean;
  welcome?: string;
  followers?: number;
  following?: boolean;
  joined_at?: string | null;
  badge?: GroupBadge | null;
  can_moderate?: boolean;
}

export interface Janny {
  name: string;
  added_at: string;
}

export interface StreamBans {
  bans: { kind?: 'ban' | 'ip ban'; name: string; guest?: string; by: string | null; reason: string; at: string; ends?: string | null }[];
  timeouts: { kind?: 'timeout'; name: string; guest?: string; by: string | null; until: string; reason?: string; at?: string }[];
}

export interface ModLogRow {
  at: string;
  actor: string;
  action: 'delete' | 'ban' | 'unban' | 'timeout' | 'untimeout' | 'janny' | 'unjanny' | string;
  target: string;
  guest?: string;
  line_id: string | null;
  snapshot: (Partial<ChatLine> & { reason?: string; seconds?: number }) | null;
}

export interface SessionRow {
  id: number;
  name: string;
  started_at: string;
  ended_at: string | null;
  last_beat_at?: string | null;
  ended_by?: 'stop' | 'video' | 'sweep' | null;
}

export interface MeInfo {
  id: string | null;
  name: string | null;
  renamed_at: string | null;
  has_password?: boolean | null;
  oauth_verified?: boolean | null;
  held?: string[];
}

export type OAuthProvider = string;

export interface OAuthIdentities {
  has_password: boolean;
  oauth_verified?: boolean;
  identities: { provider: OAuthProvider; linked_at: string; name?: string | null; avatar?: string | null }[];
}

export interface Owner {
  name: string;
  session: number;
  token: number;
}

export interface Health {
  ok: boolean;
  env: string;
  version: string | null;
  deployed_at: string | null;
  build: string;
  up_secs: number;
  postgres: boolean;
  redis: boolean;
  debug_db: boolean;
  video: boolean;
  video_up_secs: number | null;
  video_build: string | null;
  live: number | null;
  s3?: boolean;
  s3_bucket?: string;
  s3_endpoint?: string;
  errors_dropped: number;
  emotes?: number | null;
}

export interface ClientError {
  id: number;
  at: string;
  env: string;
  build: string | null;
  kind: string;
  page: string;
  stream: string | null;
  phase: string | null;
  me: string | null;
  ip: string | null;
  ua: string | null;
  message: string;
  stack: string | null;
  extra: Record<string, unknown> | null;
}

interface RequestOptions {
  report?: boolean;
  timeoutMs?: number;
  cache?: RequestCache;
  signal?: AbortSignal;
}

export async function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const raw = body instanceof Blob;
  const res = fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': raw ? body.type : 'application/json' },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    signal: options.signal ?? (options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs)),
    cache: options.cache
  });
  return answerOf<T>(method, path, res, options);
}

type Progress = ((sent: number) => void) | undefined;

function uploadWithProgress<T>(
  method: 'PUT' | 'POST',
  path: string,
  body: Blob | FormData,
  onProgress: Progress,
  tooBig: string | null = null,
  failed = 'could not reach the server'
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    if (body instanceof Blob && body.type) xhr.setRequestHeader('content-type', body.type);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as T);
        return;
      }
      const said = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : '';
      if (xhr.status >= 500 && xhr.status !== 502 && xhr.status !== 504) {
        report('api', `${method} ${new URL(path, location.origin).pathname}: http ${xhr.status}${said ? ` ${said}` : ''}`);
      }
      reject(new ApiError(said || (xhr.status === 413 && tooBig ? tooBig : `http ${xhr.status}`), xhr.status));
    };
    xhr.onerror = () => reject(new ApiError(failed, 0));
    xhr.send(body);
  });
}

async function answerOf<T>(method: string, path: string, response: Promise<Response>, options: RequestOptions = {}): Promise<T> {
  const res = await response;
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const said = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : '';
  if (options.report !== false && res.status >= 500 && res.status !== 502 && res.status !== 504) {
    report('api', `${method} ${new URL(path, location.origin).pathname}: http ${res.status}${said ? ` ${said}` : ''}`);
  }
  if (!res.ok) throw new ApiError(said || `http ${res.status}`, res.status, data);
  return data as T;
}

export type StatsDays = 7 | 30;

export interface StreamStatsRow {
  id: number;
  name: string;
  started_at: string;
  ended_at: string | null;
  live: boolean;
  duration_secs: number;
  peak_viewers: number;
  avg_viewers: number | null;
  watch_secs: number;
  unique_viewers: number;
}

export interface StreamDetail extends StreamStatsRow {
  points: [number, number][];
  account_viewers: number;
  anon_viewers: number;
  new_follows: number;
  chat_messages: number;
  chatters: number;
}

export interface StatsSummary {
  days: StatsDays;
  streams: number;
  live_secs: number;
  avg_viewers: number | null;
  peak_viewers: number;
  watch_secs: number;
  unique_viewers: number;
  new_follows: number;
}

export interface Stats {
  summary: StatsSummary;
  streams: StreamStatsRow[];
  last: StreamDetail | null;
}

function ownerQuery(owner: Owner): string {
  return `session=${owner.session}&token=${owner.token}`;
}

export type DestinationPlatform = 'twitch' | 'kick' | 'youtube' | 'custom';

export interface Destination {
  id: string;
  platform: DestinationPlatform;
  name: string | null;
  enabled: boolean;
  has_key: boolean;
  connected_at: string;
  relay?: RelayStatus;
  chat?: RelayStatus;
}

export interface RelayStatus {
  state: 'connecting' | 'live' | 'error' | 'off';
  message?: string | null;
  note?: string | null;
}

export interface Destinations {
  platforms: DestinationPlatform[];
  relay?: boolean;
  direct?: boolean;
  external_chat?: ExternalChat;
  destinations: Destination[];
}

export type ExternalChat = 'off' | 'studio' | 'everyone';

export interface ChatSources {
  sources: unknown;
  external_chat?: ExternalChat | null;
}

export interface DirectGrant {
  session: string;
  targets: { id: string; platform: DestinationPlatform; url: string; key: string }[];
}

export interface RelayGrant {
  session: string;
  token: string;
  whip: string;
}

export const destinationStartUrl = (platform: Exclude<DestinationPlatform, 'custom'>) => `/api/auth/${platform}/start`;

export type ShieldFlags = { keys: boolean; dms: boolean; media: boolean; groups: boolean; unfurl: boolean; passkeys?: boolean; passkey_login?: boolean; link?: boolean; optin?: boolean };
export type LoginPasskey = { cred_hash: string; cred_id: string; label: string; created_at: number; last_used_at: number | null };
export type LoginPasskeyBegin = { challenge: string; rp_id: string; timeout_ms: number };
export type LoginPasskeyRegister = LoginPasskeyBegin & { user_id: string; exclude: string[] };
export type LoginPasskeyAssertion = { cred_id: string; client_data: string; auth_data: string; signature: string; user_handle: string };
export type LoginPasskeyBody = { cred_id: string; client_data: string; attestation_object: string; label: string };
export type ShieldConfig = { enabled: ShieldFlags; allowed: boolean; rp_id?: string; moderation_keys: { mkid: string; ed25519: string }[]; limits: Record<string, number> };
export type ShieldPasskey = {
  cred_hash: string;
  cred_id: string;
  prf_salt: string;
  kid: string;
  iv: string;
  ct: string;
  label: string;
  aaguid: string | null;
  transports: string[];
  created_at: number;
  last_used_at: number | null;
};
export type ShieldPasskeyBody = { cred_id: string; prf_salt: string; kid: string; iv: string; ct: string; label: string; aaguid?: string; transports?: string[] };
export type ShieldLinkState = 'new' | 'open' | 'joined' | 'revealed' | 'sealed' | 'done' | 'gone';
export type ShieldLinkPeer = { device?: string | null; place?: string | null; at?: number | null; abroad?: boolean };
export type ShieldLinkMade = { link_id: string; handle: string; expires_ms: number };
export type ShieldLinkJoined = { link_id: string; giver: ShieldLinkPeer };
export type ShieldLinkJoin = { link_id?: string; handle?: string; via: 1 | 2; epk: string };
export type ShieldLinkView = {
  state: ShieldLinkState;
  reason?: string;
  via?: number;
  epk_c?: string;
  commit?: string;
  epk_j?: string;
  peer?: ShieldLinkPeer;
  iv?: string;
  ct?: string;
  expires_ms?: number;
};
export type ShieldKey = { user_id: string; name: string; kid: string; x25519: string; ed25519: string; binding_sig: string; created_ms: number; retired_at?: string | null };
export type ShieldMe = { key: ShieldKey | null; history: string[]; logins: number };
export type ShieldKeyBody = { kid: string; x25519: string; ed25519: string; binding_sig: string; created_ms: number };

export const api = {
  me: () => request<MeInfo>('GET', '/api/me'),
  shieldConfig: () => request<ShieldConfig>('GET', '/api/shield/config', undefined, { report: false }),
  shieldMe: () => request<ShieldMe>('GET', '/api/shield/me', undefined, { report: false }),
  putShieldKeys: (body: ShieldKeyBody) => request<{ key: ShieldKey }>('PUT', '/api/shield/keys', body, { report: false }),
  deleteShieldKeys: () => request<null>('DELETE', '/api/shield/keys', undefined, { report: false }),
  shieldKeysOf: (name: string) => request<ShieldKey>('GET', `/api/shield/keys/${encodeURIComponent(name)}`, undefined, { report: false }),
  shieldKeyHistory: (kid: string) => request<ShieldKey>('GET', `/api/shield/keys/history/${encodeURIComponent(kid)}`, undefined, { report: false }),
  shieldPasskeys: () => request<{ passkeys: ShieldPasskey[] }>('GET', '/api/shield/passkeys', undefined, { report: false }),
  addShieldPasskey: (body: ShieldPasskeyBody) => request<{ passkey: ShieldPasskey }>('POST', '/api/shield/passkeys', body, { report: false }),
  renameShieldPasskey: (cred: string, label: string) =>
    request<{ passkey: ShieldPasskey }>('PATCH', `/api/shield/passkeys/${encodeURIComponent(cred)}`, { label }, { report: false }),
  usedShieldPasskey: (cred: string) => request<null>('POST', `/api/shield/passkeys/${encodeURIComponent(cred)}/used`, undefined, { report: false }),
  removeShieldPasskey: (cred: string) => request<null>('DELETE', `/api/shield/passkeys/${encodeURIComponent(cred)}`, undefined, { report: false }),
  passkeyLoginBegin: () => request<LoginPasskeyBegin>('POST', '/api/login/passkey/begin', undefined, { report: false }),
  passkeyLogin: (body: LoginPasskeyAssertion) => request<{ id: string; name: string }>('POST', '/api/login/passkey', body, { report: false }),
  loginPasskeys: () => request<{ passkeys: LoginPasskey[] }>('GET', '/api/passkeys', undefined, { report: false }),
  beginLoginPasskey: () => request<LoginPasskeyRegister>('POST', '/api/passkeys/begin', undefined, { report: false }),
  addLoginPasskey: (body: LoginPasskeyBody) => request<{ passkey: LoginPasskey }>('POST', '/api/passkeys', body, { report: false }),
  removeLoginPasskey: (cred: string) => request<null>('DELETE', `/api/passkeys/${encodeURIComponent(cred)}`, undefined, { report: false }),
  makeShieldLink: () => request<ShieldLinkMade>('POST', '/api/shield/links', {}, { report: false }),
  commitShieldLink: (id: string, commit: string) => request<null>('POST', `/api/shield/links/${encodeURIComponent(id)}/commit`, { commit }, { report: false }),
  joinShieldLink: (body: ShieldLinkJoin) => request<ShieldLinkJoined>('POST', '/api/shield/links/join', body, { report: false }),
  revealShieldLink: (id: string, epk: string) => request<null>('POST', `/api/shield/links/${encodeURIComponent(id)}/reveal`, { epk }, { report: false }),
  sealShieldLink: (id: string, iv: string, ct: string) => request<null>('POST', `/api/shield/links/${encodeURIComponent(id)}/seal`, { iv, ct }, { report: false }),
  shieldLink: (id: string) => request<ShieldLinkView>('GET', `/api/shield/links/${encodeURIComponent(id)}`, undefined, { report: false, cache: 'no-store' }),
  doneShieldLink: (id: string) => request<null>('POST', `/api/shield/links/${encodeURIComponent(id)}/done`, undefined, { report: false }),
  stopShieldLink: (id: string, reason: 'mismatch' | 'cancel') => request<null>('DELETE', `/api/shield/links/${encodeURIComponent(id)}`, { reason }, { report: false }),
  destinations: () => request<Destinations>('GET', '/api/destinations', undefined, { report: false }),
  setExternalChat: (mode: ExternalChat) => request<{ external_chat: ExternalChat }>('PUT', '/api/destinations/external-chat', { mode }),
  chatSources: (name: string) => request<ChatSources>('GET', `/api/streamers/${encodeURIComponent(name)}/chat-sources`, undefined, { report: false }),
  addCustomDestination: (url: string, key: string, name?: string) => request<Destination>('POST', '/api/destinations/custom', { url, key, name }),
  removeDestination: (id: string) => request<null>('DELETE', `/api/destinations/${encodeURIComponent(id)}`),
  setDestinationEnabled: (id: string, enabled: boolean) => request<Destination>('POST', `/api/destinations/${encodeURIComponent(id)}/enabled`, { enabled }),
  refreshDestination: (id: string) => request<Destination>('POST', `/api/destinations/${encodeURIComponent(id)}/refresh`),
  goLiveDestinations: (title: string, category?: string, privacy?: 'unlisted' | 'public' | 'private') =>
    request<{ results: { id: string; platform: DestinationPlatform; ok: boolean; error?: string }[] }>('POST', '/api/destinations/live', { title, category, privacy }),
  relayStart: (name: string, session: number, token: number, title?: string) =>
    request<RelayGrant>('POST', '/api/relay/start', { name, session, token, title }, { report: false }),
  relayDirect: (name: string, session: number, token: number, title?: string) =>
    request<DirectGrant>('POST', '/api/relay/direct', { name, session, token, title }, { report: false }),
  relayStop: () => request<{ ok: boolean }>('POST', '/api/relay/stop', undefined, { report: false }),
  stopDestinations: () => request<{ results: { id: string; platform: DestinationPlatform; ok: boolean; ended?: number; error?: string }[] }>('POST', '/api/destinations/stop'),
  meAsked: (response: Promise<Response>) => answerOf<MeInfo>('GET', '/api/me', response),
  signup: (name: string, password: string, turnstile_token?: string) =>
    request<{ name: string }>('POST', '/api/signup', { name, password, turnstile_token }),
  login: (name: string, password: string, turnstile_token?: string) =>
    request<{ name: string }>('POST', '/api/login', { name, password, turnstile_token }),
  turnstileConfig: () => request<{ enabled: boolean; siteKey: string | null }>('GET', '/api/config/turnstile'),
  logout: () => request<null>('POST', '/api/logout'),
  logoutAll: () => request<null>('POST', '/api/logout-all'),
  changePassword: (old: string, next: string) => request<null>('POST', '/api/password', { old, new: next }),
  oauthProviders: () => request<{ providers: OAuthProvider[] }>('GET', '/api/oauth/providers'),
  oauthIdentities: () => request<OAuthIdentities>('GET', '/api/oauth/identities'),
  oauthUnlink: (provider: OAuthProvider) => request<null>('POST', `/api/oauth/${provider}/unlink`),
  nameFree: (name: string) => request<{ free: boolean }>('GET', `/api/names/${encodeURIComponent(name)}`),
  oauthSignupInfo: () => request<{ provider: OAuthProvider; suggested: string }>('GET', '/api/oauth/signup'),
  oauthSignup: (name: string, turnstile_token?: string) =>
    request<{ id: string; name: string }>('POST', '/api/oauth/signup', { name, turnstile_token }),
  oauthHandoff: (code: string, state: string) =>
    request<{ next: 'done' | 'pick'; provider?: OAuthProvider }>('POST', '/api/oauth/handoff', { code, state }),
  rename: (name: string, password: string) => request<{ id: string; name: string; renamed_at: string }>('POST', '/api/name', { name, password }),
  groups: () => request<Group[]>('GET', '/api/groups').then(learnedAll),
  createGroup: (group: NewGroup) => request<Group>('POST', '/api/groups', group),
  joinGroup: (name: string) => request<{ pending?: boolean } | null>('POST', `/api/groups/${encodeURIComponent(name)}/join`),
  leaveGroup: (name: string) => request<null>('POST', `/api/groups/${encodeURIComponent(name)}/leave`),
  setPrimaryGroup: (name: string) => request<null>('PUT', `/api/groups/${encodeURIComponent(name)}/primary`),
  clearPrimaryGroup: (name: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(name)}/primary`),
  favoriteGroup: (name: string) => request<null>('POST', `/api/groups/${encodeURIComponent(name)}/favorite`),
  unfavoriteGroup: (name: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(name)}/favorite`),
  deleteGroup: (name: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(name)}`),
  group: (name: string, roster?: number) =>
    request<GroupRoom>('GET', `/api/groups/${encodeURIComponent(name)}${roster === undefined ? '' : `?roster=${roster}`}`).then(learnedOne),
  groupMessages: (name: string, limit?: number) =>
    request<Record<string, ChatLine[]>>('GET', `/api/groups/${encodeURIComponent(name)}/messages${limit === undefined ? '' : `?limit=${limit}`}`),
  explore: () => request<Explore>('GET', '/api/explore').then(learnedExplore),
  createChannel: (server: string, name: string, about = '', kind: ChannelKind = 'text') =>
    request<Channel>('POST', `/api/groups/${encodeURIComponent(server)}/channels`, { name, about, kind }),
  joinVoice: (server: string, channel: string, tab: string, rejoin = false) =>
    request<VoiceGrant>('POST', `/api/groups/${encodeURIComponent(server)}/voice/${encodeURIComponent(channel)}/join`, { tab, rejoin }, { report: false }),
  setChannelOrder: (server: string, order: string[]) => request<{ order: string[] }>('PUT', `/api/groups/${encodeURIComponent(server)}/channels`, { order }),
  editChannel: (server: string, channel: string, edit: { name?: string; about?: string }) =>
    request<Channel>('PUT', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}`, edit),
  deleteChannel: (server: string, channel: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}`),
  setChannelCooldown: (server: string, channel: string, seconds: number) =>
    request<{ cooldown: number }>('PUT', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/cooldown`, { seconds }),
  setChannelRoles: (server: string, channel: string, roles: string[]) =>
    request<{ channel: string; roles: string[] }>('PUT', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/roles`, { roles }),
  muteChannel: (server: string, channel: string) => request<null>('PUT', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/mute`),
  channelPins: (server: string, channel: string) =>
    request<{ pins: PinnedLine[] }>('GET', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/pins`),
  pinLine: (server: string, channel: string, id: string) =>
    request<PinnedLine>('POST', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/pins/${encodeURIComponent(id)}`),
  unpinLine: (server: string, channel: string, id: string) =>
    request<null>('DELETE', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/pins/${encodeURIComponent(id)}`),
  unmuteChannel: (server: string, channel: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/mute`),
  readChannel: (server: string, channel: string) => request<null>('PUT', `/api/groups/${encodeURIComponent(server)}/channels/${encodeURIComponent(channel)}/read`),
  saveGroupName: (name: string, title: string) =>
    request<{ title: string; renamed_at: number | null; slug: string }>('PUT', `/api/groups/${encodeURIComponent(name)}/name`, { name: title }),
  saveGroupAbout: (name: string, about: string) => request<{ about: string }>('PUT', `/api/groups/${encodeURIComponent(name)}/about`, { about }),
  saveGroupTabTitle: (name: string, tabTitle: string) =>
    request<{ tab_title: string | null }>('PUT', `/api/groups/${encodeURIComponent(name)}/tab-title`, { tab_title: tabTitle }),
  saveGroupColor: (name: string, color: string, textColor: string | null) =>
    request<{ color: string; text_color: string | null }>('PUT', `/api/groups/${encodeURIComponent(name)}/color`, { color, text_color: textColor ?? 'auto' }),
  setGroupPublic: (name: string, isPublic: boolean) => request<{ public: boolean }>('PUT', `/api/groups/${encodeURIComponent(name)}/access`, { public: isPublic }),
  setGroupAdult: (name: string, adult: boolean) => request<{ adult: boolean; locked: boolean }>('PUT', `/api/groups/${encodeURIComponent(name)}/adult`, { adult }),
  liftGroupAdultLock: (name: string) => request<{ adult: boolean; locked: boolean }>('DELETE', `/api/groups/${encodeURIComponent(name)}/adult/lock`),
  setMemberOrder: (name: string, order: 'name' | 'newest' | 'oldest') => request<{ order: string }>('PUT', `/api/groups/${encodeURIComponent(name)}/order`, { order }),
  saveGroupIcon: (name: string, jpeg: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ icon: number }>('PUT', `/api/groups/${encodeURIComponent(name)}/icon`, jpeg, onProgress),
  saveGroupBanner: (name: string, jpeg: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ banner: number }>('PUT', `/api/groups/${encodeURIComponent(name)}/banner`, jpeg, onProgress),
  groupEmotes: (group: string) => request<{ emotes: GroupEmote[]; max: number; manage: boolean }>('GET', `/api/groups/${encodeURIComponent(group)}/emotes`),
  uploadEmote: (group: string, picture: Blob, name: string, onProgress?: Progress) => {
    const form = new FormData();
    form.set('name', name);
    form.set('image', picture, 'emote');
    return uploadWithProgress<GroupEmote>('POST', `/api/groups/${encodeURIComponent(group)}/emotes`, form, onProgress);
  },
  renameEmote: (group: string, id: string, name: string) =>
    request<GroupEmote>('PATCH', `/api/groups/${encodeURIComponent(group)}/emotes/${encodeURIComponent(id)}`, { name }),
  deleteEmote: (group: string, id: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/emotes/${encodeURIComponent(id)}`),
  myEmotes: () => request<{ emotes: Emote[]; group?: string | null }>('GET', '/api/emotes/mine'),
  emotes: (ids: readonly string[]) => request<{ emotes: Emote[] }>('GET', `/api/emotes?ids=${ids.map(encodeURIComponent).join(',')}`),
  groupMembers: (name: string) => request<GroupMember[]>('GET', `/api/groups/${encodeURIComponent(name)}/members`),
  groupMembersPage: (name: string, page: { limit: number; after?: string | null; q?: string }) => {
    const query = new URLSearchParams({ limit: String(page.limit) });
    if (page.after) query.set('after', page.after);
    if (page.q) query.set('q', page.q);
    return request<{ members: GroupMember[]; next: string | null }>('GET', `/api/groups/${encodeURIComponent(name)}/members?${query}`);
  },
  groupBans: (name: string) => request<GroupBan[]>('GET', `/api/groups/${encodeURIComponent(name)}/bans`),
  createRole: (group: string, role: RoleBody) => request<GroupRole>('POST', `/api/groups/${encodeURIComponent(group)}/roles`, role),
  saveRole: (group: string, id: string, role: RoleBody) => request<GroupRole>('PUT', `/api/groups/${encodeURIComponent(group)}/roles/${id}`, role),
  deleteRole: (group: string, id: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/roles/${id}`),
  giveRole: (group: string, id: string, name: string) => request<null>('POST', `/api/groups/${encodeURIComponent(group)}/roles/${id}/members`, { name }),
  takeRole: (group: string, id: string, name: string) =>
    request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/roles/${id}/members/${encodeURIComponent(name)}`),
  timeoutMember: (group: string, name: string, seconds: number, reason = '') =>
    request<null>('POST', `/api/groups/${encodeURIComponent(group)}/timeout`, { name, seconds, reason }),
  liftTimeout: (group: string, name: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/timeout/${encodeURIComponent(name)}`),
  groupTimeouts: (group: string) => request<GroupTimeout[]>('GET', `/api/groups/${encodeURIComponent(group)}/timeouts`),
  transferOwnership: (group: string, name: string) => request<null>('POST', `/api/groups/${encodeURIComponent(group)}/transfer`, { name }),
  renameOwnerRole: (group: string, name: string) => request<{ name: string }>('PUT', `/api/groups/${encodeURIComponent(group)}/owner-role`, { name }),
  revokeOwner: (group: string, name: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/owners/${encodeURIComponent(name)}`),
  kickMember: (group: string, name: string) => request<null>('POST', `/api/groups/${encodeURIComponent(group)}/kick`, { name }),
  groupMember: (group: string, name: string) => request<GroupMember>('GET', `/api/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(name)}`),
  groupMemberMessages: (group: string, name: string, before?: string | null) => {
    const query = before ? `?before=${encodeURIComponent(before)}` : '';
    return request<{ lines: MemberLine[]; next: string | null }>('GET', `/api/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(name)}/messages${query}`);
  },
  deleteGroupMessage: (group: string, channel: string, id: string) =>
    request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/channels/${encodeURIComponent(channel)}/messages/${encodeURIComponent(id)}`),
  voiceMute: (group: string, name: string, muted: boolean) =>
    request<{ muted: boolean }>('POST', `/api/groups/${encodeURIComponent(group)}/voice-mute`, { name, muted }),
  voiceDisconnect: (group: string, name: string) => request<null>('POST', `/api/groups/${encodeURIComponent(group)}/voice-disconnect`, { name }),
  banMember: (group: string, name: string, reason: string) => request<null>('POST', `/api/groups/${encodeURIComponent(group)}/ban`, { name, reason }),
  unbanMember: (group: string, name: string) => request<null>('DELETE', `/api/groups/${encodeURIComponent(group)}/bans/${encodeURIComponent(name)}`),
  deleteChatLine: (name: string, id: string) => request<null>('DELETE', `/api/streams/${encodeURIComponent(name)}/chat/${encodeURIComponent(id)}`),
  hideStreamEmbed: (name: string, id: string) => request<null>('POST', `/api/streams/${encodeURIComponent(name)}/chat/${encodeURIComponent(id)}/embed/hide`),
  hideGroupEmbed: (group: string, channel: string, id: string) =>
    request<null>('POST', `/api/groups/${encodeURIComponent(group)}/channels/${encodeURIComponent(channel)}/messages/${encodeURIComponent(id)}/embed/hide`),
  banFromChat: (name: string, who: string, reason = '', guest?: string) =>
    request<null>('POST', `/api/streams/${encodeURIComponent(name)}/bans`, { name: who, reason, ...(guest ? { guest } : {}) }),
  unbanFromChat: (name: string, who: string) => request<null>('DELETE', `/api/streams/${encodeURIComponent(name)}/bans/${encodeURIComponent(who)}`),
  unbanGuestFromChat: (name: string, guest: string) => request<null>('DELETE', `/api/streams/${encodeURIComponent(name)}/bans/guest/${encodeURIComponent(guest)}`),
  timeoutInChat: (name: string, who: string, seconds: number, guest?: string, reason = '') =>
    request<null>('POST', `/api/streams/${encodeURIComponent(name)}/timeouts`, { name: who, seconds, reason, ...(guest ? { guest } : {}) }),
  adjustChatTimeout: (name: string, who: string, seconds: number, guest?: string) =>
    request<{ left: number | null }>('PATCH', `/api/streams/${encodeURIComponent(name)}/timeouts`, { name: who, seconds, ...(guest ? { guest } : {}) }),
  liftChatTimeout: (name: string, who: string) => request<null>('DELETE', `/api/streams/${encodeURIComponent(name)}/timeouts/${encodeURIComponent(who)}`),
  liftGuestChatTimeout: (name: string, guest: string) => request<null>('DELETE', `/api/streams/${encodeURIComponent(name)}/timeouts/guest/${encodeURIComponent(guest)}`),
  chatMode: (name: string) => request<{ mode: ChatMode }>('GET', `/api/streams/${encodeURIComponent(name)}/chat-mode`),
  setChatMode: (name: string, mode: ChatMode) => request<null>('PUT', `/api/streams/${encodeURIComponent(name)}/chat-mode`, { mode }),
  chatBans: (name: string) => request<StreamBans>('GET', `/api/streams/${encodeURIComponent(name)}/bans`),
  modLog: (name: string) => request<ModLogRow[]>('GET', `/api/streams/${encodeURIComponent(name)}/mod-log`),
  streamJannies: (name: string) => request<Janny[]>('GET', `/api/streams/${encodeURIComponent(name)}/jannies`),
  addStreamJanny: (name: string, who: string) => request<null>('POST', `/api/streams/${encodeURIComponent(name)}/jannies`, { name: who }),
  removeStreamJanny: (name: string, who: string) => request<null>('DELETE', `/api/streams/${encodeURIComponent(name)}/jannies/${encodeURIComponent(who)}`),
  siteJannies: () => request<Janny[]>('GET', '/api/jannies'),
  addSiteJanny: (who: string) => request<null>('POST', '/api/jannies', { name: who }),
  removeSiteJanny: (who: string) => request<null>('DELETE', `/api/jannies/${encodeURIComponent(who)}`),
  streams: () => request<LiveStream[]>('GET', '/api/streams', undefined, { cache: 'no-store' }),
  streamsAsked: (response: Promise<Response>) => answerOf<LiveStream[]>('GET', '/api/streams', response),
  streamer: (name: string) => request<Streamer>('GET', `/api/streamers/${name}`),
  sessions: (name: string, from: Date, to: Date) =>
    request<SessionRow[]>(
      'GET',
      `/api/streamers/${encodeURIComponent(name)}/sessions?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`
    ),
  following: () => request<Followed[]>('GET', '/api/following'),
  follow: (name: string) => request<null>('POST', `/api/streamers/${encodeURIComponent(name)}/follow`),
  unfollow: (name: string) => request<null>('POST', `/api/streamers/${encodeURIComponent(name)}/unfollow`),
  search: (q: string) => request<SearchHit[]>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  mentions: (ctx: string, q: string, limit: number, signal?: AbortSignal) =>
    request<Mention[]>('GET', `/api/mentions?ctx=${encodeURIComponent(ctx)}&q=${encodeURIComponent(q)}&limit=${limit}`, undefined, { signal }),
  uploadChatImage: (picture: Blob, onProgress?: Progress) => uploadWithProgress<{ id: string }>('POST', '/api/chat-images', picture, onProgress),
  uploadChatVideo: (video: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ id: string; poster: string; duration_ms?: number; width?: number | null; height?: number | null; bytes?: number }>(
      'POST',
      '/api/chat-videos',
      video,
      onProgress,
      'video too big. 10 mb at most',
      'could not send the video'
    ),
  uploadChatAudio: (audio: Blob, peaks: readonly number[] | undefined, onProgress?: Progress) =>
    uploadWithProgress<{ id: string; duration_ms: number; peaks?: number[] | null }>(
      'POST',
      `/api/chat-audio${peaksQuery(peaks)}`,
      audio,
      onProgress,
      'voice message too big. 2 mb at most',
      'could not send the voice message'
    ),
  people: () => request<Person[]>('GET', '/api/people'),
  recent: () => request<Recent[]>('GET', '/api/recent'),
  dms: () => request<DmThread[]>('GET', '/api/dms'),
  dmThread: (name: string, before?: number) =>
    request<{ name: string; friends: boolean; lines: DmLine[]; shield?: DmShield; keys?: DmKeys }>(
      'GET',
      `/api/dm/${encodeURIComponent(name)}${before === undefined ? '' : `?before=${before}`}`
    ),
  sendSealedDm: (name: string, sealed: DmWire, blobs: string[] = []) =>
    request<DmLine & { to: string }>('POST', `/api/dm/${encodeURIComponent(name)}`, { kind: 'sealed', sealed, blobs }, { report: false }),
  setDmShield: (name: string, on: boolean, sealed: DmWire) =>
    request<DmShield & { id: number }>('PUT', `/api/dm/${encodeURIComponent(name)}/shield`, { on, sealed }, { report: false }),
  offDmShield: (name: string, sealed: DmWire) =>
    request<DmShield & { id: number | null }>('POST', `/api/dm/${encodeURIComponent(name)}/shield/off`, { sealed }, { report: false }),
  askDmShield: (name: string) => request<{ pending: DmShieldPending | null }>('POST', `/api/dm/${encodeURIComponent(name)}/shield/request`, undefined, { report: false }),
  cancelDmShield: (name: string) => request<{ pending: null }>('POST', `/api/dm/${encodeURIComponent(name)}/shield/cancel`, undefined, { report: false }),
  declineDmShield: (name: string) => request<{ pending: null }>('POST', `/api/dm/${encodeURIComponent(name)}/shield/decline`, undefined, { report: false }),
  nudgeDmShield: (name: string) => request<(DmLine & { to: string }) | null>('POST', `/api/dm/${encodeURIComponent(name)}/shield/nudge`, undefined, { report: false }),
  sendDm: (name: string, text: string, images: string[] = [], reply: number | null = null, video: string | null = null, audio: string | null = null, unsealed = false) =>
    request<DmLine & { to: string }>('POST', `/api/dm/${encodeURIComponent(name)}`, {
      ...(unsealed ? { kind: 'plain' } : {}),
      text,
      images,
      ...(reply === null ? {} : { reply }),
      ...(video === null ? {} : { video }),
      ...(audio === null ? {} : { audio })
    }),
  mascotDm: (name: string, mascot: Mascot) =>
    request<DmLine & { to: string }>('POST', `/api/dm/${encodeURIComponent(name)}`, { kind: 'mascot', mascot }),
  reactDm: (name: string, id: number, emoji: string, on: boolean) =>
    request<{ id: number; reactions: unknown }>('PUT', `/api/dm/${encodeURIComponent(name)}/react`, { id, emoji, on }),
  readDm: (name: string, id: number) => request<null>('PUT', `/api/dm/${encodeURIComponent(name)}/read`, { id }),
  hideDmEmbed: (name: string, id: number) => request<null>('POST', `/api/dm/${encodeURIComponent(name)}/embed/hide`, { id }),
  deleteDm: (name: string, id: number) => request<null>('POST', `/api/dm/${encodeURIComponent(name)}/delete`, { id }),
  deleteDmPlaintext: (name: string) => request<{ deleted: number }>('POST', `/api/dm/${encodeURIComponent(name)}/delete-plaintext`),
  startDmCall: (name: string, tab: string) => request<DmCallAnswer>('POST', `/api/dm/${encodeURIComponent(name)}/call`, { tab }, { report: false }),
  acceptDmCall: (name: string, id: string, tab: string) =>
    request<DmCallAnswer>('POST', `/api/dm/${encodeURIComponent(name)}/call/accept`, { id, tab }, { report: false }),
  declineDmCall: (name: string, id: string) => request<null>('POST', `/api/dm/${encodeURIComponent(name)}/call/decline`, { id }, { report: false }),
  endDmCall: (name: string, id: string) => request<null>('POST', `/api/dm/${encodeURIComponent(name)}/call/end`, { id }, { report: false }),
  searchDm: (name: string, q: string) => request<{ lines: DmLine[] }>('GET', `/api/dm/${encodeURIComponent(name)}/search?q=${encodeURIComponent(q)}`),
  notifications: () => request<{ settings: NotifySettings; items: Notification[] }>('GET', '/api/notifications'),
  readNotifications: (id: number) => request<null>('PUT', '/api/notifications/read', { id }),
  dismissNotification: (id: number) => request<null>('DELETE', `/api/notifications/${id}`),
  saveNotifySettings: (settings: NotifySettings) => request<NotifySettings>('PUT', '/api/notifications/settings', settings),
  saveBio: (name: string, bio: string) => request<{ name: string; bio: string }>('PUT', `/api/streamers/${name}`, { bio }),
  aboutBlocks: (name: string) => request<AboutPage>('GET', `/api/streamers/${encodeURIComponent(name)}/about-blocks`).then(withCols),
  aboutDraft: (name: string) => request<AboutPage>('GET', `/api/streamers/${encodeURIComponent(name)}/about-blocks/draft`).then(withCols),
  saveAboutDraft: (name: string, blocks: AboutBlock[], cols: number, pcols?: number) =>
    request<AboutPage>('PUT', `/api/streamers/${encodeURIComponent(name)}/about-blocks`, { blocks, cols, ...(pcols === undefined ? {} : { pcols }) }).then(withCols),
  publishAbout: (name: string) => request<AboutPage>('POST', `/api/streamers/${encodeURIComponent(name)}/about-blocks/publish`).then(withCols),
  saveAboutFile: (name: string, type: 'image' | 'video' | 'sound', file: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ id: number; type: string; src: string }>('PUT', `/api/streamers/${encodeURIComponent(name)}/about-file?type=${type}`, file, onProgress),
  saveAvatar: (name: string, jpeg: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ name: string; avatar: number }>('PUT', `/api/streamers/${name}/avatar`, jpeg, onProgress),
  avatarInUse: (name: string) => request<AvatarInUse>('GET', `/api/streamers/${name}/avatar/use`),
  useAvatar: (name: string, pick: AvatarPick) => request<AvatarInUse>('PUT', `/api/streamers/${name}/avatar/use`, { use: pick }),
  saveStreamThumb: (name: string, jpeg: Blob, onProgress?: Progress) => uploadWithProgress<{ id: number }>('PUT', `/api/streamers/${name}/thumbs`, jpeg, onProgress),
  deleteStreamThumb: (name: string, id: number) => request<null>('DELETE', `/api/streamers/${name}/thumbs/${id}`),
  streamThumbUrl: (name: string, id: number) => `/api/streamers/${encodeURIComponent(name)}/thumbs/${id}`,
  saveAsset: (name: string, file: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ id: number; mime: string; bytes: number }>('PUT', `/api/streamers/${name}/assets`, file, onProgress),
  deleteAsset: (name: string, id: number) => request<null>('DELETE', `/api/streamers/${name}/assets/${id}`),
  listAssets: (name: string) => request<{ assets: { id: number; mime: string; bytes: number }[] }>('GET', `/api/streamers/${name}/assets`),
  assetUrl: (name: string, id: number) => `/api/streamers/${encodeURIComponent(name)}/assets/${id}`,
  demoModels: () => request<{ models: DemoModel[] }>('GET', '/api/models'),
  demoModelUrl: (model: Pick<DemoModel, 'id' | 'v'>) => `/api/models/${encodeURIComponent(model.id)}?v=${encodeURIComponent(model.v)}`,
  demoModelThumbUrl: (model: Pick<DemoModel, 'id' | 'v'>) => `/api/models/${encodeURIComponent(model.id)}/thumb?v=${encodeURIComponent(model.v)}`,
  saveOffline: (name: string, jpeg: Blob, onProgress?: Progress) =>
    uploadWithProgress<{ name: string; offline: number }>('PUT', `/api/streamers/${name}/offline`, jpeg, onProgress),
  deleteOffline: (name: string) => request<null>('DELETE', `/api/streamers/${name}/offline`),
  offlineUrl: (name: string, version: number) => `/api/streamers/${encodeURIComponent(name)}/offline?v=${version}`,
  saveOfflineNote: (name: string, note: string) => request<{ name: string; offline_note: string }>('PUT', `/api/streamers/${name}/offline-note`, { note }),
  saveWelcome: (name: string, welcome: { on: boolean; message: string }) =>
    request<{ name: string; welcome_on: boolean; welcome: string }>('PUT', `/api/streamers/${name}/welcome`, welcome),
  saveSocials: (name: string, socials: Socials) => request<{ name: string; socials: Socials }>('PUT', `/api/streamers/${name}/socials`, socials),
  setPresence: (name: string, status: PresenceChoice) => request<{ status: PresenceChoice; presence: Presence }>('PUT', `/api/streamers/${name}/presence`, { status }),
  avatarUrl: (name: string, version: number) => `/api/streamers/${encodeURIComponent(name)}/avatar?v=${version}`,
  goLive: (name: string) => request<Grant>('POST', `/api/streams/${name}/go-live`),
  heartbeat: (owner: Owner) => request<{ ok: boolean }>('POST', `/api/streams/${owner.name}/heartbeat?${ownerQuery(owner)}`),
  stop: (owner: Owner) => request<{ ok: boolean }>('POST', `/api/streams/${owner.name}/stop?${ownerQuery(owner)}`),
  stopBeacon: (owner: Owner) => navigator.sendBeacon(`/api/streams/${owner.name}/stop?${ownerQuery(owner)}`),
  watch: (name: string) => request<WatchGrant>('POST', `/api/streams/${name}/watch`, undefined, { timeoutMs: 15000 }),
  watchAsked: (name: string, response: Promise<Response>) => answerOf<WatchGrant>('POST', `/api/streams/${name}/watch`, response),
  watching: (name: string, anon: string) =>
    request<{ ok: boolean; counted: boolean }>('POST', `/api/streams/${name}/watching?anon=${encodeURIComponent(anon)}`, undefined, { report: false }),
  watchingBeacon: (name: string, anon: string) => navigator.sendBeacon(`/api/streams/${name}/watching?anon=${encodeURIComponent(anon)}&leave=1`),
  stats: (days: StatsDays) => request<Stats>('GET', `/api/stats?days=${days}`),
  statsStream: (id: number) => request<StreamDetail>('GET', `/api/stats/streams/${id}`),
  thumbUrl: (name: string, bucket: number) => `/thumb/${encodeURIComponent(name)}.jpg?t=${bucket}`,
  health: async (): Promise<Health> => {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.headers.get('content-type')?.includes('json')) throw new ApiError(`http ${res.status}`, res.status);
    return (await res.json()) as Health;
  },
  errors: (kind?: string, limit = 200) =>
    request<ClientError[]>('GET', `/api/errors?limit=${limit}${kind ? `&kind=${encodeURIComponent(kind)}` : ''}`, undefined, { report: false })
};

export function statusOf(err: unknown): number | undefined {
  return err instanceof ApiError ? err.status : undefined;
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
