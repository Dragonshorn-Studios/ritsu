//! Pacing YouTube requests when slow mode is enabled.
//!
//! YouTube's bot checks and 403 rate limits are often triggered by back-to-back
//! automated requests. When slow mode is on, Ritsu spaces out YouTube calls at
//! two levels: a 10–25 second jittered pause between consecutive YouTube tracks
//! in the queue (never delaying the first track, and never touching SoundCloud),
//! and a shared minimum gap across all YouTube `yt-dlp` invocations so lookups,
//! searches, and downloads do not stampede YouTube simultaneously.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::ytdlp::CancelToken;

/// Minimum idle time after the last YouTube job before the next one starts
/// immediately without a slow-mode pause.
pub const STREAK_RESET_IDLE: Duration = Duration::from_secs(20);

/// Minimum and maximum jittered pause between consecutive YouTube jobs in a queue streak.
pub const QUEUE_MIN_DELAY_SECS: u64 = 10;
pub const QUEUE_MAX_DELAY_SECS: u64 = 25;

/// Minimum spacing between any two YouTube `yt-dlp` invocations while slow mode is on.
pub const REQUEST_GAP: Duration = Duration::from_secs(4);

/// Built-in yt-dlp sleep flags applied only to YouTube commands in slow mode.
pub const YTDLP_SLEEP_ARGS: &[&str] = &[
    "--sleep-requests",
    "1.5",
    "--sleep-interval",
    "8",
    "--max-sleep-interval",
    "18",
];

/// Computes how much longer a YouTube queue job should wait before starting,
/// given how long ago the previous YouTube job finished and a jitter seed.
///
/// Returns `None` for the first track (no prior YouTube job) or after an idle
/// period of at least [`STREAK_RESET_IDLE`], so single downloads stay snappy.
pub fn next_queue_delay(elapsed_since_last: Option<Duration>, seed: u64) -> Option<Duration> {
    let elapsed = elapsed_since_last?;
    if elapsed >= STREAK_RESET_IDLE {
        return None;
    }
    let span = QUEUE_MAX_DELAY_SECS - QUEUE_MIN_DELAY_SECS + 1;
    let target_secs = QUEUE_MIN_DELAY_SECS + (seed % span);
    let target = Duration::from_secs(target_secs);
    let remaining = target.saturating_sub(elapsed);
    (remaining > Duration::ZERO).then_some(remaining)
}

fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// For tests: the whole pause a fresh streak gives the job that is `call`-th
/// to ask, the first being 0. The jitter is a fixed sequence, so a test can
/// know it.
#[cfg(test)]
pub(crate) fn streak_target(call: u64) -> Duration {
    next_queue_delay(Some(Duration::ZERO), splitmix64(call)).unwrap_or(Duration::ZERO)
}

/// Tracks when the last YouTube queue job finished and produces jittered delays.
#[derive(Debug, Default)]
pub struct StreakTracker {
    last_finished: Mutex<Option<Instant>>,
    counter: AtomicU64,
}

impl StreakTracker {
    pub fn record_finished(&self, now: Instant) {
        *self.last_finished.lock().expect("streak lock") = Some(now);
    }

    /// How long the next YouTube job should pause, or `None` if no pause is needed.
    pub fn next_delay(&self, now: Instant) -> Option<Duration> {
        let elapsed = self
            .last_finished
            .lock()
            .expect("streak lock")
            .map(|last| now.saturating_duration_since(last));
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        next_queue_delay(elapsed, splitmix64(n))
    }

    /// Clears the streak, so that the next YouTube job starts at once.
    pub fn reset(&self) {
        *self.last_finished.lock().expect("streak lock") = None;
    }
}

/// Coordinates YouTube `yt-dlp` calls across the queue worker and interactive
/// lookups/searches so they stay spaced by at least [`REQUEST_GAP`].
#[derive(Debug, Default)]
pub struct RequestGate {
    next_slot: Mutex<Option<Instant>>,
}

impl RequestGate {
    /// Reserves a start time at least `gap` after any previously reserved slot,
    /// returning how long the caller should sleep before invoking `yt-dlp`
    /// (zero when slow mode is off or no recent call is in flight).
    pub fn reserve(&self, slow_mode: bool, gap: Duration, now: Instant) -> Duration {
        if !slow_mode {
            return Duration::ZERO;
        }
        let mut slot = self.next_slot.lock().expect("request gate lock");
        let start = match *slot {
            Some(next) if next > now => next,
            _ => now,
        };
        *slot = Some(start + gap);
        start.saturating_duration_since(now)
    }

    /// Waits for the reserved slow-mode delay, if any. A `cancel` given here
    /// ends the wait; `true` says it did.
    pub fn wait_turn(&self, slow_mode: bool, cancel: Option<&CancelToken>) -> bool {
        let delay = self.reserve(slow_mode, REQUEST_GAP, Instant::now());
        self.wait_for(delay, cancel)
    }

    fn wait_for(&self, delay: Duration, cancel: Option<&CancelToken>) -> bool {
        // A look someone is waiting on screen has no job to cancel: it simply waits.
        let Some(token) = cancel else {
            if delay > Duration::ZERO {
                std::thread::sleep(delay);
            }
            return false;
        };
        let deadline = Instant::now() + delay;
        while Instant::now() < deadline {
            if token.wait_timeout(deadline.saturating_duration_since(Instant::now())) {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_track_and_idle_tracks_are_never_delayed() {
        assert_eq!(next_queue_delay(None, 0), None);
        assert_eq!(
            next_queue_delay(Some(Duration::ZERO), 0),
            Some(Duration::from_secs(QUEUE_MIN_DELAY_SECS)),
            "a track finishing immediately before the next triggers the cooldown"
        );
        assert_eq!(
            next_queue_delay(Some(STREAK_RESET_IDLE), 5),
            None,
            "20s idle resets the streak"
        );
        assert_eq!(next_queue_delay(Some(Duration::from_secs(60)), 5), None);
    }

    #[test]
    fn consecutive_tracks_wait_within_jittered_bounds() {
        // With tiny elapsed time, the remaining delay rounds up to 10..=25s.
        for seed in 0..64u64 {
            let delay = next_queue_delay(Some(Duration::from_millis(1)), seed).unwrap();
            let secs = delay.as_secs() + u64::from(delay.subsec_nanos() > 0);
            assert!(
                (QUEUE_MIN_DELAY_SECS..=QUEUE_MAX_DELAY_SECS).contains(&secs),
                "seed {seed} produced {secs}s ({delay:?})"
            );
        }

        // Elapsed time since the previous job finished is subtracted.
        // Seed 0 -> target 10 + (splitmix64(0) % 16).
        let target0 = Duration::from_secs(
            QUEUE_MIN_DELAY_SECS
                + (splitmix64(0) % (QUEUE_MAX_DELAY_SECS - QUEUE_MIN_DELAY_SECS + 1)),
        );
        assert_eq!(
            next_queue_delay(Some(target0), splitmix64(0)),
            None,
            "already waited full target"
        );
        let half = target0 / 2;
        assert_eq!(
            next_queue_delay(Some(half), splitmix64(0)),
            Some(target0 - half)
        );
    }

    #[test]
    fn streak_tracker_varies_consecutive_delays_and_resets() {
        let tracker = StreakTracker::default();
        let t0 = Instant::now();
        assert_eq!(tracker.next_delay(t0), None);

        tracker.record_finished(t0);
        let samples: Vec<u64> = (0..8)
            .map(|_| tracker.next_delay(t0).unwrap().as_secs())
            .collect();
        assert!(samples
            .iter()
            .all(|&s| (QUEUE_MIN_DELAY_SECS..=QUEUE_MAX_DELAY_SECS).contains(&s)));
        let unique: std::collections::HashSet<u64> = samples.into_iter().collect();
        assert!(
            unique.len() >= 4,
            "expected varied delays across 8 draws, got {unique:?}"
        );

        tracker.reset();
        assert_eq!(tracker.next_delay(t0), None);
    }

    #[test]
    fn request_gate_is_noop_when_slow_mode_is_off() {
        let gate = RequestGate::default();
        let now = Instant::now();
        assert_eq!(gate.reserve(false, REQUEST_GAP, now), Duration::ZERO);
        assert_eq!(gate.reserve(false, REQUEST_GAP, now), Duration::ZERO);
    }

    #[test]
    fn request_gate_spaces_concurrent_reservations_by_gap() {
        let gate = RequestGate::default();
        let now = Instant::now();
        assert_eq!(gate.reserve(true, REQUEST_GAP, now), Duration::ZERO);
        assert_eq!(gate.reserve(true, REQUEST_GAP, now), REQUEST_GAP);
        assert_eq!(
            gate.reserve(true, REQUEST_GAP, now),
            REQUEST_GAP * 2,
            "third simultaneous request gets the third slot"
        );
        let later = now + REQUEST_GAP * 5;
        assert_eq!(gate.reserve(true, REQUEST_GAP, later), Duration::ZERO);
    }

    #[test]
    fn a_wait_no_one_can_cancel_sits_out_the_whole_delay() {
        // A look on screen (a pasted link, a search) passes no job to cancel.
        let gate = RequestGate::default();
        let start = Instant::now();
        assert!(!gate.wait_for(Duration::from_millis(300), None));
        assert!(
            start.elapsed() >= Duration::from_millis(250),
            "the delay was not waited out: {:?}",
            start.elapsed()
        );
        // With nothing to wait for it returns at once.
        let start = Instant::now();
        assert!(!gate.wait_for(Duration::ZERO, None));
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn a_cancel_ends_the_wait_for_a_turn_at_once() {
        let gate = RequestGate::default();
        // Someone else's call is under way, so the next has a turn to wait for.
        gate.reserve(true, REQUEST_GAP, Instant::now());
        let token = CancelToken::new();
        let later = token.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            later.cancel();
        });
        let start = Instant::now();
        assert!(gate.wait_turn(true, Some(&token)));
        assert!(
            start.elapsed() < REQUEST_GAP,
            "the turn was still {REQUEST_GAP:?} away; a cancel must not sit it out"
        );
        // A job already cancelled never waits for a turn at all.
        assert!(gate.wait_for(REQUEST_GAP, Some(&token)));
    }
}
