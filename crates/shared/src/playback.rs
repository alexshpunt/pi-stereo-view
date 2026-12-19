//! Scenario, playback clock and reader-follow policy shared by both engines.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scenario {
    Streaming,
    History,
    Mixed,
}

impl Scenario {
    pub fn key(self) -> &'static str {
        match self {
            Self::Streaming => "streaming",
            Self::History => "history",
            Self::Mixed => "mixed",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Streaming => "Streaming",
            Self::History => "History",
            Self::Mixed => "Mixed",
        }
    }

    pub fn from_key(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "streaming" | "stream" => Some(Self::Streaming),
            "history" => Some(Self::History),
            "mixed" => Some(Self::Mixed),
            _ => None,
        }
    }

    pub const ALL: [Scenario; 3] = [Self::Streaming, Self::History, Self::Mixed];
}

pub const DEFAULT_SPEED: f64 = 80.0;
pub const MIN_SPEED: f64 = 1.0;
pub const MAX_SPEED: f64 = 1000.0;

/// Playback clock. `position` is in simulator tokens (fractional while playing).
pub struct Player {
    pub scenario: Scenario,
    pub speed: f64,
    pub position: f64,
    pub max_tokens: usize,
    pub playing: bool,
    pub last_tick: Option<std::time::Instant>,
}

impl Player {
    pub fn new(scenario: Scenario, max_tokens: usize) -> Self {
        Self {
            scenario,
            speed: DEFAULT_SPEED,
            position: if scenario == Scenario::History {
                max_tokens as f64
            } else {
                0.0
            },
            max_tokens,
            playing: false,
            last_tick: None,
        }
    }

    pub fn set_speed(&mut self, speed: f64) {
        self.speed = if speed.is_finite() {
            speed.clamp(MIN_SPEED, MAX_SPEED)
        } else {
            DEFAULT_SPEED
        };
    }

    pub fn reset_clock(&mut self) {
        self.last_tick = None;
    }

    /// Advance wall-clock based playback. Returns true while the position changed or play
    /// state changed.
    pub fn tick(&mut self, dt_secs: f64) -> bool {
        if !self.playing {
            return false;
        }
        let before = self.position;
        self.position = (self.position + dt_secs.max(0.0) * self.speed).min(self.max_tokens as f64);
        if self.position >= self.max_tokens as f64 {
            self.position = self.max_tokens as f64;
            self.playing = false;
        }
        self.position != before
    }

    /// Fixed-delta advance used by headless tests and deterministic self-checks.
    pub fn step_tokens(&mut self, tokens: f64) -> bool {
        let before = self.position;
        self.position = (self.position + tokens).min(self.max_tokens as f64);
        if self.position >= self.max_tokens as f64 {
            self.playing = false;
        }
        self.position != before
    }
}

/// Shared scroll-follow policy. The reader is pulled to new content only while they are at
/// the tail; scrolling away disengages follow and replay updates must not move the viewport.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FollowState {
    following: bool,
    threshold_px: f32,
}

impl Default for FollowState {
    fn default() -> Self {
        Self {
            following: true,
            threshold_px: 8.0,
        }
    }
}

impl FollowState {
    pub fn is_following(&self) -> bool {
        self.following
    }

    pub fn on_user_scroll(&mut self, distance_from_bottom_px: f32) -> bool {
        let was = self.following;
        self.following = distance_from_bottom_px <= self.threshold_px;
        was != self.following
    }

    pub fn jump_to_latest(&mut self) {
        self.following = true;
    }

    pub fn should_scroll_to_tail_after_update(&self) -> bool {
        self.following
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_speed_is_eighty_and_clamped() {
        let mut p = Player::new(Scenario::Streaming, 100);
        assert_eq!(p.speed, 80.0);
        p.set_speed(0.0);
        assert_eq!(p.speed, 1.0);
        p.set_speed(5000.0);
        assert_eq!(p.speed, 1000.0);
        p.set_speed(f64::NAN);
        assert_eq!(p.speed, 80.0);
    }

    #[test]
    fn tick_advances_and_stops_at_end() {
        let mut p = Player::new(Scenario::Streaming, 10);
        p.playing = true;
        assert!(p.tick(0.05)); // 4 tokens at 80/s
        assert_eq!(p.position, 4.0);
        assert!(p.playing);
        p.seek_fraction(0.9);
        assert!(p.tick(0.05));
        assert_eq!(p.position, 10.0);
        assert!(!p.playing);
        assert!(!p.tick(1.0));
    }

    #[test]
    fn follow_disengages_when_reader_scrolls_away() {
        let mut f = FollowState::default();
        assert!(f.should_scroll_to_tail_after_update());
        f.on_user_scroll(200.0);
        assert!(!f.is_following());
        assert!(!f.should_scroll_to_tail_after_update());
        f.on_user_scroll(2.0);
        assert!(f.is_following());
        f.jump_to_latest();
        assert!(f.is_following());
    }
}

impl Player {
    pub fn seek_fraction(&mut self, fraction: f32) {
        let fraction = fraction.clamp(0.0, 1.0);
        self.position = fraction as f64 * self.max_tokens as f64;
    }
}
