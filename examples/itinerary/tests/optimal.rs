use itinerary::{Point, Trip, shortest, work_units};

fn distance(a: Point, b: Point) -> u32 {
    a.x.abs_diff(b.x) + a.y.abs_diff(b.y)
}

fn brute_force(home: Point, start: Point, rest: &mut [Point]) -> u32 {
    if rest.is_empty() {
        return distance(start, home);
    }
    let mut best = u32::MAX;
    for i in 0..rest.len() {
        rest.swap(0, i);
        let d = distance(start, rest[0]) + brute_force(home, rest[0], &mut rest[1..]);
        best = best.min(d);
        rest.swap(0, i);
    }
    best
}

#[test]
fn matches_exhaustive_search() {
    for size in 2..=9 {
        for seed in 1..=4 {
            let points: Vec<_> = (0..size)
                .map(|i| Point {
                    x: (i * 31 + seed * 3) % 19 - 9,
                    y: (i * seed * 13) % 11 - 5,
                })
                .collect();
            let route = shortest(Trip {
                points: points.clone(),
            })
            .unwrap();
            let mut order = route.order.clone();
            assert_eq!(order.pop(), Some(0));
            assert_eq!(order[0], 0);
            order.sort();
            assert_eq!(order, (0..size as u32).collect::<Vec<_>>());
            let actual: u32 = route
                .order
                .windows(2)
                .map(|p| distance(points[p[0] as usize], points[p[1] as usize]))
                .sum();
            assert_eq!(route.distance, actual);
            assert_eq!(
                actual,
                brute_force(points[0], points[0], &mut points[1..].to_vec())
            );
        }
    }
}

#[test]
fn bounded_on_degenerate_and_extreme_points() {
    for size in [0, 1, 17] {
        assert!(work_units(size).is_err());
        assert!(
            shortest(Trip {
                points: vec![Point { x: 0, y: 0 }; size]
            })
            .is_err()
        );
    }
    assert!(
        shortest(Trip {
            points: vec![Point { x: i32::MIN, y: 0 }; 2]
        })
        .is_err()
    );
    assert_eq!(work_units(16).unwrap(), 7_372_800);
    let route = shortest(Trip {
        points: vec![Point { x: 1, y: 1 }; 16],
    })
    .unwrap();
    assert_eq!(route.distance, 0);
    assert_eq!(route.order.len(), 17);
}
