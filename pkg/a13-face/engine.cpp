// SPDX-License-Identifier: GPL-2.0-or-later
// a13-face-engine: the eyes of a13-faced (own code). It finds the faces in a
// camera frame (the detector, OpenCV's FaceDetectorYN) and describes the largest
// one with 128 numbers (the recognizer, OpenCV's FaceRecognizerSF); both models
// are the person's own files (a13-faced). It keeps nothing: a
// frame comes in on stdin, its answer goes out on stdout, both are gone
// after that. a13-faced keeps it running (the models load once) and decides
// everything else (who it is, whether the face is alive, the rules).
//
// Usage: a13-face-engine DETECTOR.onnx RECOGNIZER.onnx
// Requests (stdin), one per frame:
//   F <width> <height> <stride> <format> <rotations> <flags>\n<stride*height bytes>
//     format: RGBA RGBx BGRA BGRx RGB BGR GRAY8 (as GStreamer names them)
//     rotations: the clockwise turns to try until a face is found, in that
//       order, comma-separated (e.g. 90,270,0,180): the front camera's
//       sensor lies sideways, and the phone may be held turned
//     flags: 1 = describe the largest face (the recognizer), 2 = a preview,
//       4 = every face, in "all" (tests: impostor pairs from group photos),
//       8 = try every turn and keep the one with the surest face (the detector
//       finds a face upside down now and then: until the turn is known),
//       16 = follow the face's texture from frame to frame (below),
//       32 = start following anew (a new attempt, another face),
//       64 = how open the eyes are (below), 128 = with the eye points used,
//       256 = the light cells (below), 512 = no detection: the face of
//       the last frame carried on by the following (16), for the frames
//       of the screen's light sequence (fast: no detector, no recognizer)
//
// Following (flag 16), for the liveness test of a13-faced: points on the
// face (corners of the eyes, nostrils, lips, brows; never the background:
// an ellipse inside the face's box) are picked in a key frame and followed
// with Lucas-Kanade optical flow, frame to frame (checked back as well).
// A flat picture (a photo, a screen) moves as a plane: one homography
// maps the key frame's points onto the current ones up to the tracker's
// noise. A head that turns does not: the nose, the cheeks and the eyes lie
// at different depths. The answer has "motion": {"pts": points followed,
// "res": the 80th percentile of the points' distance from the best
// homography, in face widths, "move": their median shift, in face widths}.
// Light cells (flag 256), for the screen-light test of a13-faced: the face
// is cut out in its own frame (the eyes' middle is the origin, the eyes'
// distance the unit, u from the first eye to the second, v down the face)
// and cut into CELL_COLS x CELL_ROWS squares of CELL_STEP units from
// (CELL_U0, CELL_V0); each square's mean brightness, linear (the camera's
// gamma 2.2 undone), 0..1, or -1 where more than a tenth of it is clipped
// (white, black or outside the picture). With the following on (16) the
// squares are the key frame's, carried along by the face's own motion, so
// a square stays on the same patch of skin while the head moves a little.
// "cellgeo": [x, y of the eyes' middle, the eyes' distance (px), the angle
// of the eye line (radians)] in this frame.
//   Q\n quits.
// Answers (stdout), one per request:
//   R {"rot":90,"n":1,"luma":0.42,"face":{"score":..,"box":[x,y,w,h],
//      "lm":[10 numbers],"emb":[128 numbers]},"ms":[detect,describe]}\n
//   (coordinates in the turned frame, upright; "face" is null without one;
//   "rot" is the turn that found it, or the first one)
//   (with flag 512: "fast":1, "face" null, "n" -1, the turn of the
//   following; "motion" and "cells" as above, or "lost":1)
//   then, with flag 2: P <w> <h> <n>\n<n bytes of RGB>: the turned frame,
//   small (PREVIEW_W wide), mirrored, for the enrolment's live picture,
//   never stored.
// At start: "I ready <ms> ms, <n> threads"; errors: a line "E <text>".
#include <opencv2/calib3d.hpp>
#include <opencv2/core.hpp>
#include <opencv2/core/utility.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/objdetect/face.hpp>
#include <opencv2/video/tracking.hpp>

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <algorithm>
#include <cstring>
#include <string>
#include <vector>

static int DETECT_W = 240;            // the detector's input width, the frame turned upright
                                      // (A13_FACE_DETECT_W: larger for tests)
static const float SCORE = 0.75f;     // a face for the detector
static const int PREVIEW_W = 240;
static const int TRACK_MAX = 90;      // points picked on a face
static const int TRACK_MIN = 14;      // fewer left: a new key frame
static const double FB_MAX = 0.7;     // px: forward-backward disagreement of a point

// the following's state between frames
struct Track {
    cv::Mat prev;                       // the last frame, grey, upright
    cv::Mat prevflat;                   // and its detail (flat_light), when a fast frame made it
    std::vector<cv::Point2f> key, cur;  // the points in the key frame and now
    int rot = -1;
    cv::Point2f eye[2];                 // the eye points in the key frame
    cv::Mat H;                          // key frame -> now (empty: not known)
    cv::Point2f last[2], lastc;         // the eye points used last, the face's centre then
    bool have_last = false;
    cv::Point2f klm[5];                 // all five landmarks in the key frame
    cv::Rect2f box;                     // the face's box now (carried on in fast frames)
    bool have_box = false;
};

static void seed(Track &t, const cv::Mat &gray, const cv::Rect2f &box)
{
    cv::Mat mask = cv::Mat::zeros(gray.size(), CV_8U);
    cv::Point2f c(box.x + box.width / 2, box.y + box.height / 2);
    cv::ellipse(mask, c, cv::Size(int(box.width * 0.40), int(box.height * 0.44)), 0, 0, 360,
                cv::Scalar(255), cv::FILLED);
    std::vector<cv::Point2f> pts;
    cv::goodFeaturesToTrack(gray, pts, TRACK_MAX, 0.005, std::max(3.0, box.width / 16.0), mask, 5);
    if (!pts.empty())
        cv::cornerSubPix(gray, pts, cv::Size(4, 4), cv::Size(-1, -1),
                         cv::TermCriteria(cv::TermCriteria::EPS + cv::TermCriteria::COUNT, 20, 0.03));
    t.key = pts;
    t.cur = pts;
}

// follows the points into `gray`; the motion's numbers into `out`
// a grey picture with its smooth light divided out (its detail, about 128).
// The smooth light (a blur of 6 px) is taken at a quarter of the size and
// brought back up: the same light, a tenth of the work (the phone's fast
// frames must keep up with the camera's 60 a second)
static cv::Mat flat_light(const cv::Mat &gray)
{
    cv::Mat f, small, blur, out;
    gray.convertTo(f, CV_32F);
    cv::resize(f, small, cv::Size((f.cols + 3) / 4, (f.rows + 3) / 4), 0, 0, cv::INTER_AREA);
    cv::GaussianBlur(small, small, cv::Size(0, 0), 1.5);
    cv::resize(small, blur, f.size(), 0, 0, cv::INTER_LINEAR);
    cv::divide(f, blur + 4.0f, f, 128.0);
    f.convertTo(out, CV_8U);
    return out;
}

// (lm: the detector's ten numbers of this frame, or null in a fast frame: then the
// points cannot be picked anew, and a lost face stays lost)
static void follow(Track &t, const cv::Mat &gray, const cv::Rect2f &box, const float *lm, bool reset,
                   std::string &out)
{
    char num[128];
    t.H.release();
    if (reset || t.prev.empty() || t.prev.size() != gray.size() || t.key.size() < size_t(TRACK_MIN)) {
        if (!lm) {
            t.key.clear();
            t.cur.clear();
            out += ",\"motion\":{\"lost\":1}";
            return;
        }
        seed(t, gray, box);
        // a new face: the detector's eye points; the same face followed anew (its
        // points were lost): where its eyes were, moved with its box
        // (the detector's eye points can be off by a tenth of the eyes' distance
        // in a frame, e.g. when the exposure jumps)
        cv::Point2f c(box.x + box.width / 2, box.y + box.height / 2);
        for (int i = 0; i < 2; i++)
            t.eye[i] = reset || !t.have_last ? cv::Point2f(lm[2 * i], lm[2 * i + 1]) : t.last[i] + (c - t.lastc);
        for (int i = 0; i < 5; i++)
            t.klm[i] = cv::Point2f(lm[2 * i], lm[2 * i + 1]);
        t.box = box;
        t.have_box = true;
        t.H = cv::Mat::eye(3, 3, CV_64F);
        t.prev = gray.clone();
        t.prevflat.release();
        snprintf(num, sizeof num, ",\"motion\":{\"seed\":%zu}", t.key.size());
        out += num;
        return;
    }
    std::vector<cv::Point2f> next, back;
    std::vector<uchar> st, st2;
    std::vector<float> err;
    const cv::Size win(21, 21);
    if (lm) {
        cv::calcOpticalFlowPyrLK(t.prev, gray, t.cur, next, st, err, win, 3);
        cv::calcOpticalFlowPyrLK(gray, t.prev, next, back, st2, err, win, 3);
    } else {
        // a fast frame: the screen's glow changes the face's light from
        // frame to frame, so both frames are followed as their detail
        // only (each divided by its own blur: the smooth light is gone)
        // (the last frame's detail kept from the fast frame before)
        cv::Mat a = t.prevflat.size() == t.prev.size() ? t.prevflat : flat_light(t.prev);
        cv::Mat b = flat_light(gray);
        t.prevflat = b;
        cv::calcOpticalFlowPyrLK(a, b, t.cur, next, st, err, win, 3);
        cv::calcOpticalFlowPyrLK(b, a, next, back, st2, err, win, 3);
    }
    std::vector<cv::Point2f> key, cur;
    std::vector<float> dx, dy;
    for (size_t i = 0; i < next.size(); i++) {
        if (st[i] && st2[i] && cv::norm(back[i] - t.cur[i]) < FB_MAX &&
            box.contains(next[i])) {
            key.push_back(t.key[i]);
            cur.push_back(next[i]);
            dx.push_back(next[i].x - t.cur[i].x);
            dy.push_back(next[i].y - t.cur[i].y);
        }
    }
    if (lm) {
        t.box = box;
    } else if (!dx.empty()) {
        // a fast frame: the box goes where the points went
        std::nth_element(dx.begin(), dx.begin() + dx.size() / 2, dx.end());
        std::nth_element(dy.begin(), dy.begin() + dy.size() / 2, dy.end());
        t.box.x += dx[dx.size() / 2];
        t.box.y += dy[dy.size() / 2];
    }
    t.key = key;
    t.cur = cur;
    t.prev = gray.clone();
    if (lm)
        t.prevflat.release();
    double res = 0, move = 0;
    int used = 0;
    if (key.size() >= size_t(TRACK_MIN)) {
        // the gross misses out first (a loose RANSAC), then the plane that
        // fits the rest best, and how far the rest is from it
        std::vector<uchar> in;
        cv::Mat H = cv::findHomography(key, cur, cv::RANSAC, 0.06 * box.width, in);
        std::vector<cv::Point2f> k2, c2;
        for (size_t i = 0; i < in.size(); i++)
            if (in[i]) {
                k2.push_back(key[i]);
                c2.push_back(cur[i]);
            }
        if (!H.empty() && k2.size() >= size_t(TRACK_MIN)) {
            cv::Mat H2 = cv::findHomography(k2, c2, 0);
            if (!H2.empty())
                H = H2;
            std::vector<cv::Point2f> proj;
            cv::perspectiveTransform(k2, proj, H);
            std::vector<double> d, m;
            for (size_t i = 0; i < k2.size(); i++) {
                d.push_back(cv::norm(proj[i] - c2[i]));
                m.push_back(cv::norm(c2[i] - k2[i]));
            }
            std::sort(d.begin(), d.end());
            std::sort(m.begin(), m.end());
            res = d[d.size() * 8 / 10] / box.width;
            move = m[m.size() / 2] / box.width;
            used = int(k2.size());
            t.H = H;
        }
    }
    snprintf(num, sizeof num, ",\"motion\":{\"pts\":%d,\"res\":%.5f,\"move\":%.4f}", used, res, move);
    out += num;
}

// The eyes' openness (flag 64), for the wink test of a13-faced. The face
// is cut out upright and scaled so that its eyes lie EYE_D pixels apart.
// An open eye has a dark round iris and pupil between the white of the eye
// and the lids; a shut eye is skin with a thin dark line of lashes. So the
// measure is a dark blob of an iris's size: a coarse blur minus a fine one
// (a difference of Gaussians), divided by the coarse one (a contrast: the
// camera's gain and the light's strength cancel out), its strongest value
// in a small window round the eye's point. A line of lashes answers this
// filter weakly, a round iris strongly.
// Where the eyes are: the detector's eye points wander by a few pixels from frame
// to frame, and further when an eye shuts (it then guesses), so with the
// following on (flag 16) the eyes are the key frame's eye points carried
// along by the face's own motion (the homography of the following); without
// it, the detector's points of this frame. Those are taken only when a
// face is new (flag 32, another turn); when the following loses its points
// (a jump of the exposure, a fast move), the eyes stay where they were,
// moved with the face's box, until it has them again.
// Answer: "eyes":[eye 1, eye 2] (the detector's order: its first eye is the
// person's right one in an unmirrored picture), "sharp": the texture of the
// lower face (nose, mouth: mean gradient over mean brightness), which a
// blurred or smeared frame loses; "bright": the cut-out face's mean
// brightness, 0..1 (a jump of the exposure); with flag 128 also "eyept":
// the points used.
static const int EYE_D = 64;

static double eye_blob(const cv::Mat &g1, const cv::Mat &g2, cv::Point2f c)
{
    const int rx = int(EYE_D * 0.18), ry = int(EYE_D * 0.12);
    double best = 0;
    for (int y = std::max(0, int(c.y) - ry); y <= std::min(g1.rows - 1, int(c.y) + ry); y++)
        for (int x = std::max(0, int(c.x) - rx); x <= std::min(g1.cols - 1, int(c.x) + rx); x++) {
            float a = g1.at<float>(y, x), b = g2.at<float>(y, x);
            best = std::max(best, double(b - a) / std::max(b, 8.0f));
        }
    return best;
}

static void eyes(const cv::Mat &gray, const cv::Point2f pt[2], bool dbg, std::string &out)
{
    cv::Point2f a = pt[0].x <= pt[1].x ? pt[0] : pt[1], b = pt[0].x <= pt[1].x ? pt[1] : pt[0];
    double dist = cv::norm(b - a);
    if (dist < 8) {
        out += ",\"eyes\":null";
        return;
    }
    const double D = EYE_D;
    double s = D / dist, ang = std::atan2(b.y - a.y, b.x - a.x);
    double cs = s * std::cos(ang), sn = s * std::sin(ang);
    cv::Point2f mid = (a + b) * 0.5f;
    const int W = int(2 * D), H = int(1.9 * D);
    const double cx = D, cy = 0.5 * D;
    // the picture's point p goes to s R(-ang) (p - mid) + (cx, cy)
    cv::Mat M = (cv::Mat_<double>(2, 3) << cs, sn, cx - cs * mid.x - sn * mid.y,
                 -sn, cs, cy + sn * mid.x - cs * mid.y);
    cv::Mat crop, f, g1, g2;
    cv::warpAffine(gray, crop, M, cv::Size(W, H), cv::INTER_AREA, cv::BORDER_REPLICATE);
    crop.convertTo(f, CV_32F);
    cv::GaussianBlur(f, g1, cv::Size(0, 0), 0.03 * D);
    cv::GaussianBlur(f, g2, cv::Size(0, 0), 0.15 * D);
    double score[2];
    for (int i = 0; i < 2; i++) {
        cv::Point2f q(float(cs * (pt[i].x - mid.x) + sn * (pt[i].y - mid.y) + cx),
                      float(-sn * (pt[i].x - mid.x) + cs * (pt[i].y - mid.y) + cy));
        score[i] = eye_blob(g1, g2, q);
    }
    // the lower face's texture (the nose and the mouth, below the eyes)
    cv::Rect low(int(cx - 0.55 * D), int(cy + 0.35 * D), int(1.1 * D), int(1.0 * D));
    low &= cv::Rect(0, 0, W, H);
    cv::Mat gx, gy;
    cv::Sobel(g1(low), gx, CV_32F, 1, 0);
    cv::Sobel(g1(low), gy, CV_32F, 0, 1);
    double sharp = cv::mean(cv::abs(gx) + cv::abs(gy))[0] / std::max(1.0, cv::mean(f(low))[0]);
    double bright = cv::mean(f)[0] / 255.0;
    char num[160];
    snprintf(num, sizeof num, ",\"eyes\":[%.4f,%.4f],\"sharp\":%.4f,\"bright\":%.4f", score[0], score[1],
             sharp, bright);
    out += num;
    if (dbg) {
        snprintf(num, sizeof num, ",\"eyept\":[%.1f,%.1f,%.1f,%.1f]", pt[0].x, pt[0].y, pt[1].x, pt[1].y);
        out += num;
    }
}

// The light cells (flag 256, see the top).
static const int CELL_COLS = 6, CELL_ROWS = 8;
static const double CELL_U0 = -0.9, CELL_V0 = -0.75, CELL_STEP = 0.3;

static void light_cells(const cv::Mat &gray, const cv::Point2f lm[5], const cv::Mat &H, std::string &out)
{
    cv::Point2f e0 = lm[0], e1 = lm[1];
    if (!H.empty()) {
        std::vector<cv::Point2f> k = {lm[0], lm[1]}, n;
        cv::perspectiveTransform(k, n, H);
        e0 = n[0];
        e1 = n[1];
    }
    // the face's frame in the key frame (or this one), then carried by H
    cv::Point2f mid = (lm[0] + lm[1]) * 0.5f, d = lm[1] - lm[0];
    double s = cv::norm(d);
    if (s < 8) {
        out += ",\"cells\":null";
        return;
    }
    cv::Point2f eu = d * float(1 / s), ev(-eu.y, eu.x);
    // crop pixels per unit: about the picture's own resolution
    const int P = std::max(20, std::min(60, int(s)));
    const int cell = std::max(4, int(std::lround(CELL_STEP * P)));
    const double unit = double(cell) / CELL_STEP;   // px per unit, exactly cell / step
    const int W = CELL_COLS * cell, Hh = CELL_ROWS * cell;
    // crop (j, i) -> canonical (U0 + (j + .5) / unit, V0 + (i + .5) / unit) -> key frame
    double a = s / unit;
    cv::Point2f o = mid + eu * float(s * (CELL_U0 + 0.5 / unit)) + ev * float(s * (CELL_V0 + 0.5 / unit));
    cv::Mat A = (cv::Mat_<double>(3, 3) << a * eu.x, a * ev.x, o.x, a * eu.y, a * ev.y, o.y, 0, 0, 1);
    cv::Mat M = H.empty() ? A : cv::Mat(H * A);
    cv::Mat crop;
    cv::warpPerspective(gray, crop, M, cv::Size(W, Hh), cv::INTER_LINEAR | cv::WARP_INVERSE_MAP,
                        cv::BORDER_CONSTANT, cv::Scalar(0));
    static float lut[256];
    static bool lut_done = false;
    if (!lut_done) {
        for (int i = 0; i < 256; i++)
            lut[i] = float(std::pow(i / 255.0, 2.2));
        lut_done = true;
    }
    out += ",\"cells\":[";
    char num[32];
    for (int r = 0; r < CELL_ROWS; r++)
        for (int c = 0; c < CELL_COLS; c++) {
            double sum = 0;
            int clipped = 0, n = 0;
            for (int y = r * cell; y < (r + 1) * cell; y++) {
                const uchar *row = crop.ptr<uchar>(y);
                for (int x = c * cell; x < (c + 1) * cell; x++) {
                    uchar v = row[x];
                    if (v >= 250 || v <= 2)
                        clipped++;
                    sum += lut[v];
                    n++;
                }
            }
            double m = clipped * 10 > n ? -1.0 : sum / n;
            snprintf(num, sizeof num, "%s%.5f", r || c ? "," : "", m);
            out += num;
        }
    snprintf(num, sizeof num, "],\"cellgeo\":[%.1f,%.1f,", (e0.x + e1.x) / 2, (e0.y + e1.y) / 2);
    out += num;
    snprintf(num, sizeof num, "%.2f,%.4f]", cv::norm(e1 - e0), std::atan2(e1.y - e0.y, e1.x - e0.x));
    out += num;
}

static double ms_since(std::chrono::steady_clock::time_point t)
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t).count();
}

static bool read_exact(void *buf, size_t n)
{
    char *p = static_cast<char *>(buf);
    while (n) {
        size_t got = fread(p, 1, n, stdin);
        if (!got)
            return false;
        p += got;
        n -= got;
    }
    return true;
}

// the frame as BGR, 3 channels (what both networks take)
static bool to_bgr(const cv::Mat &raw, const std::string &fmt, cv::Mat &bgr)
{
    if (fmt == "RGBA" || fmt == "RGBx")
        cv::cvtColor(raw, bgr, cv::COLOR_RGBA2BGR);
    else if (fmt == "BGRA" || fmt == "BGRx")
        cv::cvtColor(raw, bgr, cv::COLOR_BGRA2BGR);
    else if (fmt == "RGB")
        cv::cvtColor(raw, bgr, cv::COLOR_RGB2BGR);
    else if (fmt == "BGR")
        bgr = raw;
    else if (fmt == "GRAY8")
        cv::cvtColor(raw, bgr, cv::COLOR_GRAY2BGR);
    else
        return false;
    return true;
}

static int channels_of(const std::string &fmt)
{
    if (fmt == "RGB" || fmt == "BGR")
        return 3;
    if (fmt == "GRAY8")
        return 1;
    return 4;
}

static void turn(const cv::Mat &src, int rot, cv::Mat &dst)
{
    switch (rot) {
    case 90: cv::rotate(src, dst, cv::ROTATE_90_CLOCKWISE); break;
    case 180: cv::rotate(src, dst, cv::ROTATE_180); break;
    case 270: cv::rotate(src, dst, cv::ROTATE_90_COUNTERCLOCKWISE); break;
    default: dst = src; break;
    }
}

static void fail(const char *what)
{
    printf("E %s\n", what);
    fflush(stdout);
    exit(1);
}

int main(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "usage: %s DETECTOR.onnx RECOGNIZER.onnx\n", argv[0]);
        return 2;
    }
    auto t0 = std::chrono::steady_clock::now();
    if (const char *dw = getenv("A13_FACE_DETECT_W"))
        DETECT_W = std::max(120, std::min(1280, atoi(dw)));
    cv::Ptr<cv::FaceDetectorYN> detector;
    cv::Ptr<cv::FaceRecognizerSF> recognizer;
    try {
        detector = cv::FaceDetectorYN::create(argv[1], "", cv::Size(DETECT_W, DETECT_W * 4 / 3),
                                              SCORE, 0.3f, 50);
        recognizer = cv::FaceRecognizerSF::create(argv[2], "");
        // the networks' first run sets up their layers: here, not in the
        // first frame of the first unlock
        cv::Mat blank(DETECT_W * 4 / 3, DETECT_W, CV_8UC3, cv::Scalar(128, 128, 128)), faces, feat;
        detector->detect(blank, faces);
        cv::Mat crop(112, 112, CV_8UC3, cv::Scalar(128, 128, 128));
        recognizer->feature(crop, feat);
        // a13-faced keeps and compares descriptions of 128 numbers
        if (feat.total() != 128) {
            printf("E models: the recognizer gives %zu numbers, not 128\n", feat.total());
            return 1;
        }
    } catch (const cv::Exception &e) {
        printf("E models: %s\n", e.what());
        return 1;
    }
    printf("I ready %.0f ms, %d threads\n", ms_since(t0), cv::getNumThreads());
    fflush(stdout);

    char line[256];
    std::vector<unsigned char> buf;
    Track track;
    while (fgets(line, sizeof line, stdin)) {
        if (line[0] == 'Q')
            break;
        int w = 0, h = 0, stride = 0, flags = 0;
        char fmtc[16] = "", rotc[64] = "";
        if (line[0] != 'F' ||
            sscanf(line, "F %d %d %d %15s %63s %d", &w, &h, &stride, fmtc, rotc, &flags) != 6 ||
            w <= 0 || h <= 0 || w > 4096 || h > 4096 || stride < w || stride > 4 * 4096)
            fail("bad request");
        std::string fmt(fmtc);
        const int ch = channels_of(fmt);
        if (stride < w * ch)
            fail("bad stride");
        buf.resize(size_t(stride) * h);
        if (!read_exact(buf.data(), buf.size()))
            break;
        cv::Mat raw(h, w, CV_8UC(ch), buf.data(), stride), bgr;
        if (!to_bgr(raw, fmt, bgr))
            fail("bad format");
        std::vector<int> rots;
        for (char *s = strtok(rotc, ","); s; s = strtok(nullptr, ","))
            rots.push_back(atoi(s));
        if (rots.empty())
            rots.push_back(0);

        if (flags & 512) {
            // a fast frame: no detection, the last face carried on
            auto tf = std::chrono::steady_clock::now();
            std::string out = "R {\"rot\":" + std::to_string(track.rot) + ",\"n\":-1,\"face\":null,\"fast\":1";
            if (track.rot >= 0 && track.have_box && !track.prev.empty()) {
                cv::Mat up, gray;
                turn(bgr, track.rot, up);
                cv::cvtColor(up, gray, cv::COLOR_BGR2GRAY);
                cv::Rect2f b = track.box;
                cv::Rect2f wide(b.x - 0.15f * b.width, b.y - 0.15f * b.height, 1.3f * b.width, 1.3f * b.height);
                try {
                    follow(track, gray, wide, nullptr, false, out);
                    if ((flags & 256) && !track.H.empty())
                        light_cells(gray, track.klm, track.H, out);
                } catch (const cv::Exception &e) {
                    track = Track();
                    out += ",\"lost\":1";
                }
            } else {
                out += ",\"lost\":1";
            }
            char num[64];
            snprintf(num, sizeof num, ",\"ms\":[%.1f,0]}\n", ms_since(tf));
            out += num;
            fputs(out.c_str(), stdout);
            fflush(stdout);
            continue;
        }

        auto td = std::chrono::steady_clock::now();
        cv::Mat up, small, faces;
        int used = rots[0];
        double scale = 1;
        try {
            float best_score = -1;
            for (size_t i = 0; i < rots.size(); i++) {
                cv::Mat u, sm, f;
                turn(bgr, rots[i], u);
                double sc = double(u.cols) / DETECT_W;
                cv::Size ds(DETECT_W, int(u.rows / sc + 0.5));
                cv::resize(u, sm, ds, 0, 0, cv::INTER_AREA);
                detector->setInputSize(ds);
                detector->detect(sm, f);
                float top = -1;
                for (int j = 0; j < f.rows; j++)
                    top = std::max(top, f.at<float>(j, 14));
                if (i == 0 || top > best_score) {
                    best_score = top;
                    used = rots[i];
                    up = u;
                    small = sm;
                    faces = f;
                    scale = sc;
                }
                if (f.rows > 0 && !(flags & 8))
                    break;
            }
        } catch (const cv::Exception &e) {
            fail("detect");
        }
        double detect_ms = ms_since(td);

        // the largest face
        int best = -1;
        float best_area = 0;
        for (int i = 0; i < faces.rows; i++) {
            float area = faces.at<float>(i, 2) * faces.at<float>(i, 3);
            if (area > best_area) {
                best_area = area;
                best = i;
            }
        }
        cv::Scalar mean = cv::mean(small);
        double luma = (0.114 * mean[0] + 0.587 * mean[1] + 0.299 * mean[2]) / 255.0;

        std::string out = "R {\"rot\":" + std::to_string(used) + ",\"n\":" + std::to_string(faces.rows);
        char num[64];
        snprintf(num, sizeof num, ",\"luma\":%.3f", luma);
        out += num;
        double embed_ms = 0;
        auto face_json = [&](int i, bool describe) {
            cv::Mat row = faces.row(i).clone();
            for (int j = 0; j < 14; j++)
                row.at<float>(0, j) *= float(scale);
            std::string f;
            snprintf(num, sizeof num, "{\"score\":%.3f,\"box\":[", row.at<float>(0, 14));
            f += num;
            for (int j = 0; j < 4; j++) {
                snprintf(num, sizeof num, "%s%.1f", j ? "," : "", row.at<float>(0, j));
                f += num;
            }
            f += "],\"lm\":[";
            for (int j = 4; j < 14; j++) {
                snprintf(num, sizeof num, "%s%.2f", j > 4 ? "," : "", row.at<float>(0, j));
                f += num;
            }
            f += "]";
            if (describe) {
                auto te = std::chrono::steady_clock::now();
                cv::Mat aligned, feat, unit;
                try {
                    recognizer->alignCrop(up, row, aligned);
                    recognizer->feature(aligned, feat);
                } catch (const cv::Exception &e) {
                    fail("describe");
                }
                cv::normalize(feat, unit);
                f += ",\"emb\":[";
                for (int j = 0; j < unit.cols; j++) {
                    snprintf(num, sizeof num, "%s%.5f", j ? "," : "", unit.at<float>(0, j));
                    f += num;
                }
                f += "]";
                embed_ms += ms_since(te);
            }
            return f + "}";
        };
        out += ",\"face\":";
        out += best >= 0 ? face_json(best, flags & 1) : std::string("null");
        if (flags & 4) {
            out += ",\"all\":[";
            for (int i = 0; i < faces.rows; i++)
                out += (i ? "," : "") + face_json(i, true);
            out += "]";
        }
        snprintf(num, sizeof num, ",\"ms\":[%.1f,%.1f]}\n", detect_ms, embed_ms);
        out += num;

        if ((flags & (16 | 64)) && best >= 0) {
            cv::Mat gray;
            cv::cvtColor(up, gray, cv::COLOR_BGR2GRAY);
            float lm[10];
            for (int j = 0; j < 10; j++)
                lm[j] = faces.at<float>(best, 4 + j) * float(scale);
            std::string m;
            if (flags & 16) {
                cv::Rect2f box(faces.at<float>(best, 0) * scale, faces.at<float>(best, 1) * scale,
                               faces.at<float>(best, 2) * scale, faces.at<float>(best, 3) * scale);
                try {
                    follow(track, gray, box, lm, (flags & 32) || track.rot != used, m);
                } catch (const cv::Exception &e) {
                    track = Track();
                }
                track.rot = used;
            }
            if (flags & 64) {
                cv::Point2f pt[2] = {cv::Point2f(lm[0], lm[1]), cv::Point2f(lm[2], lm[3])};
                cv::Point2f c((faces.at<float>(best, 0) + faces.at<float>(best, 2) / 2) * float(scale),
                              (faces.at<float>(best, 1) + faces.at<float>(best, 3) / 2) * float(scale));
                if ((flags & 16) && !track.H.empty()) {
                    std::vector<cv::Point2f> key(track.eye, track.eye + 2), now;
                    cv::perspectiveTransform(key, now, track.H);
                    pt[0] = now[0];
                    pt[1] = now[1];
                } else if ((flags & 16) && track.have_last) {
                    // the following lost the face in this frame
                    pt[0] = track.last[0] + (c - track.lastc);
                    pt[1] = track.last[1] + (c - track.lastc);
                }
                if (flags & 16) {
                    track.last[0] = pt[0];
                    track.last[1] = pt[1];
                    track.lastc = c;
                    track.have_last = true;
                }
                try {
                    eyes(gray, pt, flags & 128, m);
                } catch (const cv::Exception &e) {
                    m += ",\"eyes\":null";
                }
            }
            if (flags & 256) {
                cv::Point2f now[5];
                for (int i = 0; i < 5; i++)
                    now[i] = cv::Point2f(lm[2 * i], lm[2 * i + 1]);
                bool carried = (flags & 16) && !track.H.empty() && track.have_box;
                try {
                    light_cells(gray, carried ? track.klm : now, carried ? track.H : cv::Mat(), m);
                } catch (const cv::Exception &e) {
                    m += ",\"cells\":null";
                }
            }
            out.insert(out.size() - 2, m);
        }
        fputs(out.c_str(), stdout);

        if (flags & 2) {
            cv::Mat prev, rgb;
            int ph = int(up.rows * double(PREVIEW_W) / up.cols + 0.5);
            cv::resize(up, prev, cv::Size(PREVIEW_W, ph), 0, 0, cv::INTER_AREA);
            cv::flip(prev, prev, 1);    // a mirror, as a selfie camera shows
            cv::cvtColor(prev, rgb, cv::COLOR_BGR2RGB);
            printf("P %d %d %zu\n", rgb.cols, rgb.rows, rgb.total() * 3);
            fwrite(rgb.data, 1, rgb.total() * 3, stdout);
        }
        fflush(stdout);
    }
    return 0;
}
