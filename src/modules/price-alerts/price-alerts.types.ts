export type WatchType = 'price_drop' | 'back_in_stock';
export type AlertStatus = 'pending' | 'sent' | 'blocked' | 'failed';
export type AlertDeliveryUpdateStatus = 'sent' | 'blocked' | 'failed';
export type PriceCheckRunStatus = 'ok' | 'error' | 'never';

export interface CreateWatchInput {
  user_id?: unknown;
  book_id?: unknown;
  watch_type?: unknown;
  target_price?: unknown;
}

export interface WatchListItemResponse {
  watch_id: string;
  user_id: string;
  book_id: string;
  watch_type: WatchType;
  title: string;
  isbn: string | null;
  initial_price: number | null;
  last_seen_price: number | null;
  target_price: number | null;
  currency: string;
  is_active: boolean;
  created_at: string;
}

export interface WatchGetListItemResponse {
  watch_id: string;
  book_id: string;
  watch_type: WatchType;
  title: string;
  isbn: string | null;
  initial_price: number | null;
  last_seen_price: number | null;
  target_price: number | null;
  currency: string;
  created_at: string;
}

export interface DeleteWatchResponse {
  ok: true;
}

export interface DeactivateUserWatchesResponse {
  ok: true;
  deactivated_count: number;
}

export interface PendingAlertItemResponse {
  id: string;
  watch_id: string;
  user_id: string;
  book_id: string;
  title: string;
  isbn: string | null;
  alert_type: WatchType;
  old_price: number | null;
  new_price: number;
  store_name: string;
  store_url: string;
  status: AlertStatus;
  created_at: string;
}

export interface UpdateAlertStatusInput {
  status?: unknown;
  error_message?: unknown;
}

export interface UpdateAlertStatusResponse {
  id: string;
  watch_id: string;
  user_id: string;
  book_id: string;
  status: AlertDeliveryUpdateStatus;
  error_message: string | null;
  updated_at: string;
  deactivated_watches_count?: number;
}

export interface AdminAlertsStatsResponse {
  active_watches_count: number;
  unique_tracked_books_count: number;
  pending_alerts_count: number;
  alerts_sent_24h: number;
  blocked_during_alerts_24h: number;
  last_run_at: string | null;
  last_run_status: PriceCheckRunStatus;
}

export interface PriceCheckRunResponse {
  books_checked: number;
  alerts_created: number;
  duration_ms: number;
}

export interface ValidInStockOffer {
  price: number;
  store_name: string;
  store_url: string;
}

export interface PriceCheckCycleOptions {
  now?: Date;
  delayBetweenBooksMs?: number;
}

export type AlertEvaluationReason =
  | 'invalid_price_range'
  | 'missing_baseline_price'
  | 'price_not_lower'
  | 'below_drop_threshold'
  | 'cooldown_active'
  | 'price_drop_threshold_met'
  | 'target_price_met'
  | 'back_in_stock_available'
  | 'unsupported_watch_type';

export interface WatchAlertRuleEvaluation {
  would_trigger: boolean;
  reason: AlertEvaluationReason;
  old_price: number | null;
  new_price: number;
  drop_amount: number | null;
  drop_percent: number | null;
  cooldown_ok: boolean;
}

export interface SimulateAlertInput {
  user_id?: unknown;
  book_id?: unknown;
  simulated_price?: unknown;
  watch_type?: unknown;
  store_name?: unknown;
  store_url?: unknown;
  enqueue_alert?: unknown;
}

export interface SimulateAlertResponse {
  dry_run: boolean;
  would_trigger: boolean;
  reason: AlertEvaluationReason;
  watch_id: string;
  old_price: number | null;
  new_price: number;
  drop_amount: number | null;
  drop_percent: number | null;
  cooldown_ok: boolean;
  alert_log_id: string | null;
}

export interface DeleteAlertLogsResponse {
  ok: true;
  deleted_count: number;
}

export const DEFAULT_MAX_TRACKED_BOOKS_PER_USER = 5;
export const DEFAULT_PRICE_CHECK_CRON = '0 */8 * * *';
export const DEFAULT_PENDING_ALERTS_LIMIT = 50;
export const MAX_PENDING_ALERTS_LIMIT = 200;
export const DEFAULT_PRICE_MAX_VALID = 10000;
export const MIN_ABSOLUTE_PRICE_DROP_UAH = 10;
export const MIN_PERCENT_PRICE_DROP = 3;
export const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DELAY_BETWEEN_BOOKS_MS = 250;
export const PRICE_CHECK_LOCK_KEY = 'price_alerts:check_lock';
export const PRICE_CHECK_LOCK_TTL_SECONDS = 1800;
export const DEFAULT_SIMULATED_STORE_NAME = 'Simulated Store (TEST)';
export const DEFAULT_SIMULATED_STORE_URL = 'https://yakaboo.ua';
