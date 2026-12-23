//! A stand-in for a web service, for tests: it listens on this machine and
//! answers as it is told, so that a path which talks to the network is run
//! without it. It speaks HTTP and nothing more, and it keeps to no pace.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use url::Url;

/// What the stand-in says to one request.
#[derive(Clone)]
pub struct Reply {
    pub status: u16,
    /// The header lines after the status line, each without its end of line.
    pub headers: Vec<String>,
    pub body: Vec<u8>,
    /// How long the whole answer is held back once the request has come.
    pub hold: Duration,
    /// How long the body is held back after the head has gone.
    pub hold_body: Duration,
    /// How long the stand-in says its body is, when that is longer than the
    /// body: the answer stops coming before it is complete.
    pub claims: Option<usize>,
}

impl Reply {
    /// An answer of `status` with an empty body.
    pub fn status(status: u16) -> Self {
        Self::with(status, Vec::new())
    }

    /// An answer of 200 holding `body`.
    pub fn ok(body: impl Into<Vec<u8>>) -> Self {
        Self::with(200, body)
    }

    /// An answer of `status` holding `body`.
    pub fn with(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.into(),
            hold: Duration::ZERO,
            hold_body: Duration::ZERO,
            claims: None,
        }
    }

    /// With a header line added, as `Retry-After: 1`.
    pub fn header(mut self, header: impl Into<String>) -> Self {
        self.headers.push(header.into());
        self
    }

    /// Held back whole for `hold` once the request has come: nothing comes
    /// for that long.
    pub fn held_for(mut self, hold: Duration) -> Self {
        self.hold = hold;
        self
    }

    /// Its head answered at once and its body held back for `hold` after.
    pub fn body_held_for(mut self, hold: Duration) -> Self {
        self.hold_body = hold;
        self
    }

    /// Said to be `length` bytes long, which is longer than the body: the
    /// answer stops coming before it is complete.
    pub fn cut_short(mut self, length: usize) -> Self {
        self.claims = Some(length);
        self
    }
}

/// A stand-in listening on this machine.
pub struct StandIn {
    /// Where it listens, as `http://127.0.0.1:<port>`, ending in no slash.
    pub at: String,
    /// The first line of each request it has taken, in the order they came.
    asked: Arc<Mutex<Vec<String>>>,
}

impl StandIn {
    /// What it has been asked so far: the first line of each request, as
    /// `GET /path?query HTTP/1.1`. A request is in it before its answer is
    /// given.
    pub fn asked(&self) -> Vec<String> {
        self.asked.lock().expect("the stand-in's record").clone()
    }
}

/// Stands in for a web service, answering each request with the next of
/// `replies`, in the order they come, and listening to nothing once every
/// one is given. Its thread is left to end on its own: nothing waits for it,
/// as a test that comes short of its replies must fail, not hang.
pub fn stand_in(replies: Vec<Reply>) -> StandIn {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port on this machine");
    let at = format!(
        "http://{}",
        listener.local_addr().expect("the stand-in's own address")
    );
    let asked = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&asked);
    std::thread::spawn(move || {
        for reply in replies {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let line = request_line(&mut stream);
            record.lock().expect("the stand-in's record").push(line);
            std::thread::sleep(reply.hold);
            // To one who gave up waiting, nothing more comes: a write that
            // fails then is no one's failure.
            let _ = write!(
                stream,
                "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                reply.status,
                reason(reply.status),
                reply.claims.unwrap_or(reply.body.len())
            );
            for header in &reply.headers {
                let _ = writeln!(stream, "{header}");
            }
            let _ = write!(stream, "\r\n");
            std::thread::sleep(reply.hold_body);
            let _ = stream.write_all(&reply.body);
        }
        // The listener goes with the thread, and the port with it.
        drop(listener);
    });
    StandIn { at, asked }
}

/// Where a recorded request went, as an address whose host is `stand-in`:
/// its path and its query.
pub fn asked_of(request: &str) -> Url {
    let target = request.split(' ').nth(1).expect("a request line's target");
    Url::parse(&format!("http://stand-in{target}")).expect("a request's target is an address")
}

/// What a recorded request asked, in the order it was put.
pub fn query_of(url: &Url) -> Vec<(String, String)> {
    url.query_pairs()
        .map(|(name, value)| (name.into_owned(), value.into_owned()))
        .collect()
}

fn request_line(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0];
    while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).is_ok_and(|read| read == 1) {
        head.push(byte[0]);
    }
    String::from_utf8_lossy(&head)
        .lines()
        .next()
        .unwrap_or_default()
        .to_string()
}

/// What a status is called, for the line that says it.
fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_as_it_is_told_and_tells_what_it_was_asked() {
        let service = stand_in(vec![
            Reply::status(503).header("Retry-After: 1"),
            Reply::ok("{\"answer\": true}").header("Content-Type: application/json"),
        ]);
        let ask = || {
            reqwest::blocking::Client::new()
                .get(format!("{}/ws/2/recording?query=a+b&fmt=json", service.at))
                .send()
                .unwrap()
        };
        let busy = ask();
        assert_eq!(busy.status().as_u16(), 503);
        assert_eq!(busy.headers().get("Retry-After").unwrap(), "1");
        // Asked before answered, so it is known as soon as the answer is.
        assert_eq!(service.asked().len(), 1);
        let answer = ask();
        assert_eq!(answer.status().as_u16(), 200);
        assert_eq!(answer.json::<serde_json::Value>().unwrap()["answer"], true);

        let asked = service.asked();
        assert_eq!(asked.len(), 2);
        assert_eq!(asked[0], "GET /ws/2/recording?query=a+b&fmt=json HTTP/1.1");
        let gone = asked_of(&asked[1]);
        assert_eq!(gone.path(), "/ws/2/recording");
        assert_eq!(
            query_of(&gone),
            vec![
                ("query".to_string(), "a b".to_string()),
                ("fmt".to_string(), "json".to_string())
            ]
        );
    }

    #[test]
    fn an_answer_cut_short_or_held_back_is_neither_whole_nor_quick() {
        let service = stand_in(vec![Reply::ok("half of it").cut_short(1000)]);
        let cut = reqwest::blocking::Client::new()
            .get(format!("{}/recording", service.at))
            .send()
            .unwrap()
            .text();
        assert!(cut.is_err());

        let quick = || {
            reqwest::blocking::Client::builder()
                .timeout(Duration::from_millis(300))
                .build()
                .unwrap()
        };
        let service = stand_in(vec![Reply::ok("late").held_for(Duration::from_secs(30))]);
        let held = quick().get(format!("{}/recording", service.at)).send();
        assert!(held.is_err_and(|error| error.is_timeout()));
        // One who gave up waiting is in the record all the same.
        assert_eq!(service.asked().len(), 1);

        // A head that comes and a body that does not.
        let service = stand_in(vec![
            Reply::ok("late").body_held_for(Duration::from_secs(30))
        ]);
        let answer = quick()
            .get(format!("{}/recording", service.at))
            .send()
            .unwrap();
        assert_eq!(answer.status().as_u16(), 200);
        assert!(answer.text().is_err_and(|error| error.is_timeout()));
    }
}
