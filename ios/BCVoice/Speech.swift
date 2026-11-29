import Foundation

/// Markdown is written to be read; this is what is left of it when it must be
/// heard. A port of `stripForSpeech` in ui/js/voice.js — keep the two in step.
enum Speech {
    static func plain(_ text: String) -> String {
        var s = text
        // (pattern, replacement) in the same order as the JS.
        let rules: [(String, String)] = [
            ("```[\\s\\S]*?```", " code "),                              // a fence is not read out
            ("(?m)(?:^[ \\t]*\\|.*\\|[ \\t]*\\n?)+", "\ntable.\n"),      // a whole table, once
            ("(?m)^[ \\t]*([-*_])(?:[ \\t]*\\1){2,}[ \\t]*$", ""),      // --- is silent
            ("(?m)^[ \\t]*#{1,6}[ \\t]+(.*?)[.!?:;…]?[ \\t]*$", "$1."), // a heading is a sentence
            ("(?m)^[ \\t]*>[ \\t]?", ""),                                // a quote is just talk
            ("(?m)^[ \\t]*(?:[-*+]|\\d+[.)])[ \\t]+(.*?)[.!?:;…]?[ \\t]*$", "$1."), // so is a list item
            ("!?\\[([^\\]\\n]*)\\]\\([^)\\n]*\\)", "$1"),                // a link's words, never its URL
            ("https?:\\S+", " link "),
            ("(?m)(^|[\\s(\"'])([*_]{1,3}|~~)(?=\\S)(.+?)\\2(?=[\\s.,;:!?)\"']|$)", "$1$3"), // emphasis
            ("[`*#\\[\\]()~]", " "),
            ("\\p{Extended_Pictographic}", " "),                         // emoji are not words
            ("[\\x{FE00}-\\x{FE0F}\\x{200D}]", ""),
            ("[^\\S\\n]+", " "),
            (" ?\\n ?", "\n"),
            ("\\n{3,}", "\n\n"),
        ]
        for (p, r) in rules {
            s = s.replacingOccurrences(of: p, with: r, options: .regularExpression)
        }
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
