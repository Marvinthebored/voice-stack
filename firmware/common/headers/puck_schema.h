#pragma once
// Snapshot of the conversation schema. Update alongside the server markers and voice prompt.
#include <string>
#include <cctype>
#include <cstdint>
namespace puck_schema {
enum Next { FOLLOWUP = 0, END = 1, IDLE = 2 };
static const uint32_t FOLLOWUP_WINDOW_MS = 5000;
static const uint32_t THINKING_WATCHDOG_MS = 300000;
static const uint32_t REPLY_SILENCE_WATCHDOG_MS = 30000;
inline std::string normalized_reply(const std::string &reply) {
  std::string t;
  for (char c : reply) t += (char) tolower((unsigned char) c);
  while (!t.empty() && isspace((unsigned char) t.back())) t.pop_back();
  size_t i = 0; while (i < t.size() && isspace((unsigned char) t[i])) i++;
  return t.substr(i);
}
inline bool reply_unspoken(const std::string &reply) {
  const auto t = normalized_reply(reply);
  return t == "[ignore]" || t == "[done]";
}
// Callers that omit context keep the original wake-turn behavior.
inline Next reply_next(const std::string &reply, bool in_followup = false) {
  const auto t = normalized_reply(reply);
  if (t == "bye!") return END;  // operator signed off (user.close)
  if (t == "you're welcome.") return END;  // operator thanked and signed off (user.thanks)
  if (t == "okay.") return END;  // operator wants nothing (user.dismiss)
  if (t == "[ignore]") return in_followup ? END : IDLE;  // speech was not addressed to the assistant
  if (t == "[done]") return FOLLOWUP;  // Fastbot already announced an action and it succeeded; operator may carry on
  return FOLLOWUP;  // a normal answer, including a follow-up question
}
}  // namespace puck_schema
