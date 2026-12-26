CREATE TABLE IF NOT EXISTS players (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  uid TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  token TEXT,
  member_id TEXT NOT NULL,
  payment_method_id TEXT NOT NULL,
  card_brand TEXT,
  card_last4 TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  consent_at TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  left_at TEXT,
  PRIMARY KEY (mode, game, uid)
);
CREATE TABLE IF NOT EXISTS skips (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  uid TEXT NOT NULL,
  session_ts TEXT NOT NULL,
  by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (mode, game, uid, session_ts)
);
CREATE TABLE IF NOT EXISTS charges (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  uid TEXT NOT NULL,
  session_ts TEXT NOT NULL,
  status TEXT NOT NULL,
  amount REAL NOT NULL,
  payment_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_attempt_at TEXT,
  refunded_amount REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, game, uid, session_ts)
);

CREATE TABLE IF NOT EXISTS games (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  running INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  stopped_at TEXT,
  PRIMARY KEY (mode, game)
);

CREATE TABLE IF NOT EXISTS profiles (
  uid TEXT PRIMARY KEY,
  email TEXT,
  name TEXT,
  pronouns TEXT,
  token TEXT,
  bio TEXT,
  avatar_id TEXT,
  avatar_data TEXT,
  interests TEXT NOT NULL DEFAULT '[]',
  other TEXT NOT NULL DEFAULT '',
  slots TEXT,
  tz TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS profiles_avatar ON profiles (avatar_id);

ALTER TABLE profiles ADD COLUMN slots_fmt TEXT;

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  mode TEXT NOT NULL,
  kind TEXT NOT NULL,
  game TEXT,
  title TEXT NOT NULL,
  body TEXT,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS reminders (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  session_ts TEXT NOT NULL,
  uid TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (mode, game, session_ts, uid)
);

ALTER TABLE notifications ADD COLUMN uid TEXT;
CREATE INDEX IF NOT EXISTS notifications_uid ON notifications (uid, read);

CREATE TABLE IF NOT EXISTS campaign_content (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  eyebrow TEXT NOT NULL DEFAULT '',
  hook TEXT NOT NULL DEFAULT '',
  intro TEXT NOT NULL DEFAULT '',
  world TEXT NOT NULL DEFAULT '',
  stakes TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '',
  banner_id TEXT,
  banner_data TEXT,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS campaign_content_banner ON campaign_content (banner_id);

CREATE TABLE IF NOT EXISTS reviews (
  uid TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  name TEXT,
  rating INTEGER NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  sessions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE reviews ADD COLUMN show_public INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS accounts_seen (
  uid TEXT PRIMARY KEY,
  email TEXT,
  seen_at TEXT NOT NULL
);

-- Game Master profiles (the page a GM fills in about themselves). One row per GM.
CREATE TABLE IF NOT EXISTS gm_profiles (
  uid TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- In-site messages between people (a player and a Game Master).
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conv TEXT NOT NULL,
  from_uid TEXT NOT NULL,
  to_uid TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages (conv, id);
CREATE INDEX IF NOT EXISTS messages_to ON messages (to_uid, read_at);
CREATE TABLE IF NOT EXISTS message_emails (
  conv TEXT NOT NULL,
  to_uid TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (conv, to_uid)
);

-- Signed Game Master Agreements (one row per signature; renewing adds a new row).
CREATE TABLE IF NOT EXISTS dm_agreements (
  id TEXT PRIMARY KEY,
  access_key TEXT NOT NULL,
  version TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  signed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  ip_hash TEXT,
  user_agent TEXT,
  text TEXT NOT NULL,
  emailed_at TEXT,
  reminded_at TEXT
);
CREATE INDEX IF NOT EXISTS dm_agreements_email ON dm_agreements (email);

-- A signed agreement can be linked to the GM account that claimed it.
ALTER TABLE dm_agreements ADD COLUMN uid TEXT;

-- Each GM's connected Whop account (where their players' payments go).
CREATE TABLE IF NOT EXISTS gm_accounts (
  uid TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL
);

-- Campaigns made by another Game Master: who owns them and their weekly sessions.
-- owner_uid is empty for Ash's own campaigns (their sessions stay in Firebase as before).
-- slots_json holds a GM's sessions: { "<slotId>": { day, hour, minute, tz, max, enabled, group } }.
ALTER TABLE campaign_content ADD COLUMN owner_uid TEXT;
ALTER TABLE campaign_content ADD COLUMN slots_json TEXT;
CREATE INDEX IF NOT EXISTS campaign_content_owner ON campaign_content (owner_uid);

-- What players say about another Game Master (Ash's reviews stay in the reviews table).
-- One review per player per Game Master.
CREATE TABLE IF NOT EXISTS gm_reviews (
  gm_uid TEXT NOT NULL,
  uid TEXT NOT NULL,
  mode TEXT NOT NULL,
  name TEXT,
  rating INTEGER NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  sessions INTEGER NOT NULL DEFAULT 0,
  show_public INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (gm_uid, uid)
);

-- Sessions added by hand, outside the weekly schedule of a game (a one-off or a run of weekly sessions).
CREATE TABLE IF NOT EXISTS extra_sessions (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  session_ts TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (mode, game, session_ts)
);

-- Tips players leave a Game Master (or Ash). A tip counts only once Whop confirms the payment.
CREATE TABLE IF NOT EXISTS tips (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  gm_slug TEXT NOT NULL,
  gm_uid TEXT NOT NULL,
  from_uid TEXT NOT NULL,
  from_name TEXT,
  amount REAL NOT NULL,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  config_id TEXT,
  payment_id TEXT,
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS tips_gm ON tips (gm_uid, status);

-- A campaign's own price and seat floor, and when it starts taking players.
-- NULL/0 means "use the site default" (price $10, minimum 3), so every campaign that
-- existed before this column behaves exactly as it did. open_mode 'now' (the default)
-- is today's behavior: open as soon as it's published. 'date' holds it closed until open_at.
-- The weekly slot shape (campaign_content.slots_json, and Ash's own Firebase slots) also
-- grows two new optional fields from here on: freq ('weekly' default, or 'biweekly') and,
-- for biweekly, anchor (the "YYYY-MM-DD" date of the first session, so there is a real date
-- to count every-other-week from instead of an ambiguous "which week" rule).
ALTER TABLE campaign_content ADD COLUMN price REAL;
ALTER TABLE campaign_content ADD COLUMN min_players INTEGER;
ALTER TABLE campaign_content ADD COLUMN open_mode TEXT NOT NULL DEFAULT 'now';
ALTER TABLE campaign_content ADD COLUMN open_at TEXT;

-- A single genre tag the Game Master picks by hand (Horror, Mystery, Political, etc, or
-- their own word). Shown as-is on the game's card. NULL falls back to "Adventure".
ALTER TABLE campaign_content ADD COLUMN tag TEXT;

-- Following a Game Master: a player can ask to hear the moment that GM publishes a new
-- campaign, without having to check their page by hand. Anyone can see how many people
-- follow a GM; only a signed-in player's own row says whether they do.
CREATE TABLE IF NOT EXISTS gm_followers (
  uid TEXT NOT NULL,
  gm_uid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (uid, gm_uid)
);
CREATE INDEX IF NOT EXISTS gm_followers_gm ON gm_followers (gm_uid);

-- What kind of campaign this is: 'campaign' (the original, ongoing-sessions shape),
-- 'oneshot' (a single scheduled session, same slot system as a campaign's freq='once'),
-- or 'pbp' (play-by-post: asynchronous, text-only, no session schedule at all). NULL/''
-- behaves exactly like 'campaign', so every row made before this column existed is unaffected.
ALTER TABLE campaign_content ADD COLUMN type TEXT;

-- Joining a play-by-post game: one flat payment, once, no card kept on file and no
-- per-session billing (there are no sessions). A member is simply in or not.
CREATE TABLE IF NOT EXISTS pbp_members (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  slug TEXT NOT NULL,
  owner_uid TEXT,
  from_uid TEXT NOT NULL,
  from_name TEXT NOT NULL,
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  config_id TEXT,
  payment_id TEXT,
  created_at TEXT NOT NULL,
  joined_at TEXT
);
CREATE INDEX IF NOT EXISTS pbp_members_slug ON pbp_members (mode, slug, status);
CREATE INDEX IF NOT EXISTS pbp_members_owner ON pbp_members (owner_uid);

-- A custom price for one player (null means the game's standard price).
ALTER TABLE players ADD COLUMN price_override REAL;

-- A group's own price from a date on (price NULL = back to the campaign price). The latest row that is not in the future wins.
CREATE TABLE IF NOT EXISTS game_prices (
  mode TEXT NOT NULL,
  game TEXT NOT NULL,
  from_ts TEXT NOT NULL,
  price REAL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (mode, game, from_ts)
);

-- One person can hold 2 seats (they bring a second player, or play two characters) and pay for both.
ALTER TABLE players ADD COLUMN seats INTEGER NOT NULL DEFAULT 1;

-- Stripe: a second payment provider, for brand-new campaigns only (every existing campaign and
-- booked player stays on Whop, untouched, forever). Which provider a campaign uses is set once at
-- creation, exactly like the `type` column above, and never changes after that. NULL/'whop' means
-- the original Whop flow; every row made before this column existed is unaffected.
ALTER TABLE campaign_content ADD COLUMN provider TEXT;

-- A GM's own connected Stripe account. A separate table from gm_accounts (not a column on it)
-- because a GM -- Ash included -- can have a Whop account AND a Stripe account at the same time.
CREATE TABLE IF NOT EXISTS gm_stripe_accounts (
  uid TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL
);

-- Which provider a player's saved card is with, and the Stripe-shaped identifiers for it (Stripe's
-- customer/payment-method ids don't fit member_id/payment_method_id above, which are Whop-specific
-- and NOT NULL). For a Stripe player those two Whop columns are written as '' and never read.
ALTER TABLE players ADD COLUMN provider TEXT;
ALTER TABLE players ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE players ADD COLUMN stripe_payment_method_id TEXT;

-- Which provider actually processed a charge (payment_id keeps meaning "that provider's payment
-- id", now sometimes a Stripe PaymentIntent id instead of a Whop one).
ALTER TABLE charges ADD COLUMN provider TEXT;
ALTER TABLE tips ADD COLUMN provider TEXT;
ALTER TABLE pbp_members ADD COLUMN provider TEXT;

-- A GM who isn't eligible for a "full" Stripe connected account (gm_stripe_accounts above --
-- that type requires card processing, which Stripe only allows in a short list of countries).
-- A "recipient" account never processes a charge itself, so Stripe allows it in many more
-- countries; the platform charges players itself and separately pays the GM their share.
-- country is set once at creation (the GM's own real country) and never changes after that.
CREATE TABLE IF NOT EXISTS gm_stripe_recipients (
  uid TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  country TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL
);

-- Which of the two Stripe paths a charge actually went through ('merchant' straight into the
-- GM's own connected account, or 'recipient' onto the platform's own balance, their share sent
-- on separately). Only meaningful when provider='stripe'; NULL on every row from before this
-- existed, which was always 'merchant' (recipient charging did not exist yet).
ALTER TABLE charges ADD COLUMN stripe_kind TEXT;
-- When a 'recipient' GM's share of this charge was actually sent on to them (payStripeRecipients
-- in pay.js). NULL until then, so that sweep knows what it still owes.
ALTER TABLE charges ADD COLUMN stripe_recipient_paid_at TEXT;

-- A picture attached to a chat message (resized down before it is ever sent), stored right on the
-- row the same way a profile picture is stored on `profiles`. NULL on a text-only message.
ALTER TABLE messages ADD COLUMN image_data TEXT;

-- Stripe's own real processing fee on this exact charge, in cents (not an estimate -- read back
-- off the charge's own balance transaction). Only ever set for provider='stripe'; NULL on every
-- row from before this existed, and on every Whop charge. Always comes off the session price
-- itself before a 'recipient' GM's share is worked out, never out of the platform's own balance.
ALTER TABLE charges ADD COLUMN stripe_fee_cents INTEGER;

-- Unix-seconds timestamp of when THIS charge's own money stops being "pending" at Stripe and
-- becomes real, withdrawable balance (Stripe's own balance_transaction.available_on). Only ever
-- set for provider='stripe'; a 'recipient' GM's charge total (recipientOwed in pay.js) is money
-- she is genuinely owed either way, but only the portion whose available_on has already passed
-- is something a withdraw can actually move right now -- the rest is real money still clearing,
-- never a reason to show a bigger "ready to withdraw" number than is actually true.
ALTER TABLE charges ADD COLUMN stripe_available_on INTEGER;

-- One row per card-setup attempt (doSetup/doSetupStripe in pay.js), so a flood of setup calls
-- can be rate-limited the same way tips and play-by-post signups already are -- each of those
-- creates a real Stripe/Whop object (a Customer, a SetupIntent, a checkout_configuration) that
-- costs real API quota, so this is the per-person counter that caps how many of those a script
-- can spin up in an hour. Never read for anything else, so nothing else needs to touch it.
CREATE TABLE IF NOT EXISTS setup_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_setup_attempts_uid_time ON setup_attempts (uid, created_at);

-- One row per real money-out event: a GM's own Stripe withdraw, or Ash sweeping the platform's
-- collected fees into her own account. Charges already show every time someone was charged;
-- this is the other half of the same ledger, every time money actually left for someone's bank.
CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  uid TEXT NOT NULL,
  kind TEXT NOT NULL, -- 'recipient' (a GM's own session earnings) or 'platform' (other GMs' 5%, swept by Ash)
  cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

-- A tip can go through either Stripe path too, same as a session charge (see charges.stripe_kind
-- above) -- a 'recipient' GM's tips land on the platform's own balance and join the same
-- recipientOwed ledger their session earnings already use, rather than a separate pot of money.
ALTER TABLE tips ADD COLUMN stripe_kind TEXT;
ALTER TABLE tips ADD COLUMN stripe_fee_cents INTEGER;
ALTER TABLE tips ADD COLUMN stripe_available_on INTEGER;
ALTER TABLE tips ADD COLUMN stripe_recipient_paid_at TEXT;
CREATE INDEX IF NOT EXISTS idx_withdrawals_mode_time ON withdrawals (mode, created_at);

-- Set to 1 the very first time this person ever saves a GM profile (see the 'save' action in
-- gm.js) -- the actual moment someone signs up as a Game Master on the site -- and never touched
-- again after that. NULL on every row from before this column existed, so every already-onboarded
-- Game Master keeps paying exactly what they do today; only a brand-new one, going forward, has
-- their players charged the extra player-side fee below.
ALTER TABLE gm_profiles ADD COLUMN player_fee INTEGER;

-- What a player actually paid on top of the session price for a charge, when the game's owner has
-- gm_profiles.player_fee set -- kept apart from `amount` so a GM's own share (amount minus their
-- cut) is never touched by it; this money is never anyone's but the platform's.
ALTER TABLE charges ADD COLUMN player_fee_cents INTEGER;

-- Extra facts a GM can optionally fill in for a campaign, shown in its "Good to Know" list: the
-- party's level range, about how many sessions the whole story is expected to take (left blank for
-- an ongoing campaign with no planned end, and meaningless for a one-shot), about how long one
-- session runs, and a content warning. All optional and NULL-safe -- a campaign with none of these
-- set simply shows none of them, exactly as it did before this column existed.
ALTER TABLE campaign_content ADD COLUMN level_min INTEGER;
ALTER TABLE campaign_content ADD COLUMN level_max INTEGER;
ALTER TABLE campaign_content ADD COLUMN session_count_min INTEGER;
ALTER TABLE campaign_content ADD COLUMN session_count_max INTEGER;
ALTER TABLE campaign_content ADD COLUMN session_length TEXT;
ALTER TABLE campaign_content ADD COLUMN content_warning TEXT;

-- Set the very first time this person ever saves a GM profile (see the 'save' action in gm.js)
-- and never touched again after that -- real tenure, not a guess. NULL on every row from before
-- this column existed; for those already-onboarded GMs the public profile read falls back to the
-- earliest dm_agreements.signed_at for their uid, which is also a real, already-recorded date
-- (signing the GM agreement is how someone becomes a GM here in the first place).
ALTER TABLE gm_profiles ADD COLUMN created_at TEXT;

-- Applications from people who want to run games here (apply.html). Only Ash reads them, in the
-- Applications tab of admin.html. answers is JSON (experience, systems, platforms, languages, paid,
-- about, link, timezone). status: new -> read -> archived. uid is set when the applicant was signed in.
CREATE TABLE IF NOT EXISTS gm_applications (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  answers TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  uid TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_gm_applications_created ON gm_applications(created_at);

-- Messages from the site's "Send Ash a Message" form (src/contact.js). emailed is 1 once the copy to Ash's inbox went out.
CREATE TABLE IF NOT EXISTS contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  email TEXT NOT NULL,
  message TEXT NOT NULL,
  ip_hash TEXT,
  emailed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_contact_messages_created ON contact_messages(created_at);

-- Two small indexes so the 5-minute Stripe checks read only the charges they need, not every charge ever made.
CREATE INDEX IF NOT EXISTS charges_stripe_owed ON charges (provider, stripe_kind) WHERE status='paid' AND stripe_recipient_paid_at IS NULL;
CREATE INDEX IF NOT EXISTS charges_stripe_nofee ON charges (provider) WHERE status='paid' AND payment_id IS NOT NULL AND (stripe_fee_cents IS NULL OR stripe_available_on IS NULL);

-- How many times the card itself was declined for this session. Each decline needs a fresh key at Stripe,
-- otherwise Stripe only repeats its first answer and the card is never really tried again.
ALTER TABLE charges ADD COLUMN stripe_try INTEGER NOT NULL DEFAULT 0;

-- Ash accepts every new Game Master: waiting -> accepted or declined. Everyone who had signed before this existed stays in.
-- (gm_applications.status can now also be accepted or declined.)
ALTER TABLE dm_agreements ADD COLUMN approval TEXT NOT NULL DEFAULT 'waiting';
UPDATE dm_agreements SET approval='accepted';

-- Ash's own session times, in the same shape Firebase kept them (one row, id 'campaigns'). Moved here
-- because only her old account may change the Firebase copy. See worker/src/ash-schedule.js.
CREATE TABLE IF NOT EXISTS ash_schedule (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
