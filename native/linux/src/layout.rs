//! Where events go, by the rules of Schedule-X 4.3.1, which draws the calendar of the web app.

/// The hours of a week that are shown even without events.
const DAY_HOURS: (i32, i32) = (7, 23);
const FEWEST_HOURS: i32 = 12;
const LOWEST_HOUR: f64 = 48.0;
const HIGHEST_HOUR: f64 = 72.0;

/// The hours on screen.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hours {
    pub first: i32,
    pub last: i32,
    /// In pixels.
    pub height: f64,
}

impl Hours {
    /// `events` are the first and the last hour with an event. The space that is there decides how
    /// high an hour is, and whether more of them are shown.
    pub fn new(events: Option<(i32, i32)>, space: i32) -> Self {
        let (first, last) = events.map_or(DAY_HOURS, |(first, last)| {
            (first.min(DAY_HOURS.0), last.max(DAY_HOURS.1))
        });
        let space = f64::from(space);
        let wanted = (last - first)
            .max(FEWEST_HOURS)
            .max((space / HIGHEST_HOUR).ceil() as i32)
            .min(24);
        let extra = wanted - (last - first);
        // As many before as after, unless the day ends there.
        let first = (first - extra / 2).clamp(0, 24 - wanted);
        let hours = f64::from(wanted);
        let height = (space / hours).clamp(LOWEST_HOUR, HIGHEST_HOUR);
        Self {
            first,
            last: first + wanted,
            height: (height * hours).round() / hours,
        }
    }

    pub fn count(self) -> i32 {
        self.last - self.first
    }

    /// The height of all of them.
    pub fn total(self) -> f64 {
        self.height * f64::from(self.count())
    }

    /// How far down a time is, in minutes from midnight.
    pub fn top(self, minutes: i32) -> f64 {
        f64::from(minutes - self.first * 60) * self.height / 60.0
    }

    /// The nearest half hour at a height, in minutes from midnight.
    pub fn half_hour_at(self, y: f64) -> i32 {
        self.first * 60 + (y / self.height * 2.0).round() as i32 * 30
    }
}

/// A column for each event, and into how many the day is divided there. `spans` are minutes, sorted
/// by start and then the longer one first.
pub fn columns(spans: &[(i32, i32)]) -> Vec<(i32, i32)> {
    let mut placed: Vec<(i32, i32)> = Vec::new();
    // The first of those that overlap each other, directly or through others.
    let mut first = 0;
    for (index, &(start, end)) in spans.iter().enumerate() {
        let before = &spans[first..index];
        let overlaps = |&(other, until): &(i32, i32)| until > start || other == start;
        if !before.iter().any(overlaps) {
            share(&mut placed[first..]);
            first = index;
        }
        let taken: Vec<_> = spans[first..index]
            .iter()
            .zip(&placed[first..])
            .filter(|(span, _)| overlaps(span))
            .map(|(_, &(column, _))| column)
            .collect();
        let column = (0..).find(|column| !taken.contains(column));
        placed.push((column.expect("there is always a next one"), 0));
        debug_assert!(end >= start);
    }
    share(&mut placed[first..]);
    placed
}

fn share(group: &mut [(i32, i32)]) {
    let count = group.iter().map(|&(column, _)| column + 1).max();
    for (_, columns) in group {
        *columns = count.unwrap_or(1);
    }
}

/// A line for each event, so that none is drawn over another. `spans` are the first and the last day
/// of each event in the week, in the order in which they get their lines.
pub fn lines(spans: &[(usize, usize)]) -> Vec<usize> {
    let mut taken: Vec<[bool; 7]> = Vec::new();
    spans
        .iter()
        .map(|&(first, last)| {
            let free = taken
                .iter()
                .position(|days| !days[first..=last].contains(&true));
            let line = free.unwrap_or_else(|| {
                taken.push([false; 7]);
                taken.len() - 1
            });
            taken[line][first..=last].fill(true);
            line
        })
        .collect()
}

/// Divides a height evenly among weeks that cannot be lower than `lowest` each.
pub fn share_height(lowest: &[f64], height: f64) -> Vec<f64> {
    let mut fixed = vec![false; lowest.len()];
    loop {
        let weeks = || lowest.iter().zip(&fixed);
        let taken: f64 = weeks()
            .filter(|(_, fixed)| **fixed)
            .map(|(lowest, _)| lowest)
            .sum();
        let free = fixed.iter().filter(|fixed| !**fixed).count();
        let share = (height - taken) / free.max(1) as f64;
        let Some(week) = weeks().position(|(lowest, fixed)| !fixed && *lowest > share) else {
            return weeks()
                .map(|(lowest, fixed)| if *fixed { *lowest } else { share })
                .collect();
        };
        fixed[week] = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_events_share_the_width() {
        assert_eq!(columns(&[]), []);
        assert_eq!(columns(&[(0, 60), (60, 120)]), [(0, 1), (0, 1)]);
        // The third takes the column the second left. The last stands alone.
        assert_eq!(
            columns(&[(0, 180), (0, 60), (60, 120), (180, 240)]),
            [(0, 2), (1, 2), (1, 2), (0, 1)]
        );
        // Two events without a length at the same minute would hide each other.
        assert_eq!(columns(&[(60, 60), (60, 60)]), [(0, 2), (1, 2)]);
    }

    #[test]
    fn events_over_days_keep_their_line() {
        assert_eq!(lines(&[(0, 2), (2, 3), (3, 6), (0, 0)]), [0, 1, 0, 1]);
    }

    #[test]
    fn a_full_week_takes_height_from_the_others() {
        let heights = share_height(&[91.0, 91.0, 127.0, 91.0, 91.0], 622.0);
        assert_eq!(heights, [123.75, 123.75, 127.0, 123.75, 123.75]);
        assert_eq!(share_height(&[91.0, 200.0], 100.0), [91.0, 200.0]);
        assert!(share_height(&[], 100.0).is_empty());
    }

    #[test]
    fn the_week_shows_the_day_and_every_event() {
        let hours = Hours::new(None, 622);
        assert_eq!((hours.first, hours.last), (7, 23));
        assert!((hours.height - 48.0).abs() < 0.01);
        let hours = Hours::new(Some((0, 2)), 622);
        assert_eq!((hours.first, hours.last), (0, 23));
        // On a high screen an hour is higher, and then there are more of them.
        let hours = Hours::new(None, 960);
        assert!((hours.height - 60.0).abs() < 0.01);
        let hours = Hours::new(None, 1440);
        assert_eq!((hours.first, hours.last), (4, 24));
    }

    #[test]
    fn a_click_finds_the_nearest_half_hour() {
        let hours = Hours::new(None, 622);
        assert_eq!(hours.half_hour_at(0.0), 7 * 60);
        assert_eq!(hours.half_hour_at(hours.top(9 * 60 + 14)), 9 * 60);
        assert_eq!(hours.half_hour_at(hours.top(9 * 60 + 16)), 9 * 60 + 30);
    }
}
