// ClipRead Stage 0.1 — 迷你 JSON 解析/生成（仅依赖 C++ 标准库）
// 用途：Native Bridge 消息的解析与响应序列化。
// 范围：覆盖 RPC 所需的 object/array/string/number/bool/null，
//       字符串转义与 \uXXXX(BMP) 处理完整，不支持代理对超出 BMP 的完整语义
//       （将 \uD800-\uDFFF 直接以 UTF-8 编码输出，与常见行为一致）。
#pragma once
#include <string>
#include <vector>
#include <utility>
#include <cstdio>

namespace mj {

struct Value;
using Member = std::pair<std::string, Value>;
using Object = std::vector<Member>;
using Array  = std::vector<Value>;

struct Value {
    enum Type { Null, Bool, Number, String, Obj, Arr } type = Null;
    bool   boolean = false;
    double number  = 0;
    std::string str;
    Object obj;
    Array  arr;

    Value() = default;
    static Value makeNull()               { return Value(); }
    static Value makeBool(bool b)         { Value v; v.type = Bool;   v.boolean = b; return v; }
    static Value makeNumber(double d)     { Value v; v.type = Number; v.number  = d; return v; }
    static Value makeString(const std::string& s) { Value v; v.type = String; v.str = s; return v; }
    static Value makeObject()             { Value v; v.type = Obj; return v; }
    static Value makeArray()              { Value v; v.type = Arr; return v; }

    void set(const std::string& key, Value v) {
        type = Obj;
        for (auto& m : obj) if (m.first == key) { m.second = std::move(v); return; }
        obj.emplace_back(key, std::move(v));
    }
    void push(Value v) { type = Arr; arr.push_back(std::move(v)); }

    const Value* find(const std::string& key) const {
        for (const auto& m : obj) if (m.first == key) return &m.second;
        return nullptr;
    }
    std::string getString(const std::string& key, const std::string& def = "") const {
        const Value* v = find(key);
        return (v && v->type == String) ? v->str : def;
    }
    double getNumber(const std::string& key, double def = 0) const {
        const Value* v = find(key);
        return (v && v->type == Number) ? v->number : def;
    }
    bool getBool(const std::string& key, bool def = false) const {
        const Value* v = find(key);
        return (v && v->type == Bool) ? v->boolean : def;
    }
};

// ---------------- 序列化 ----------------

inline void escapeInto(std::string& out, const std::string& s) {
    out += '"';
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b";  break;
            case '\f': out += "\\f";  break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out += static_cast<char>(c);
                }
        }
    }
    out += '"';
}

inline void dumpInto(std::string& out, const Value& v) {
    switch (v.type) {
        case Value::Null:   out += "null"; break;
        case Value::Bool:   out += v.boolean ? "true" : "false"; break;
        case Value::Number: {
            char buf[40];
            if (v.number == static_cast<long long>(v.number))
                std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(v.number));
            else
                std::snprintf(buf, sizeof(buf), "%.17g", v.number);
            out += buf;
            break;
        }
        case Value::String: escapeInto(out, v.str); break;
        case Value::Obj: {
            out += '{';
            bool first = true;
            for (const auto& m : v.obj) {
                if (!first) out += ',';
                first = false;
                escapeInto(out, m.first);
                out += ':';
                dumpInto(out, m.second);
            }
            out += '}';
            break;
        }
        case Value::Arr: {
            out += '[';
            bool first = true;
            for (const auto& e : v.arr) {
                if (!first) out += ',';
                first = false;
                dumpInto(out, e);
            }
            out += ']';
            break;
        }
    }
}

inline std::string dump(const Value& v) {
    std::string out;
    dumpInto(out, v);
    return out;
}

// ---------------- 解析 ----------------

struct Parser {
    const std::string& s;
    size_t i = 0;
    std::string error;

    explicit Parser(const std::string& src) : s(src) {}

    bool fail(const std::string& msg) {
        if (error.empty()) error = msg + " at offset " + std::to_string(i);
        return false;
    }

    void skipWs() {
        while (i < s.size() && (s[i]==' '||s[i]=='\t'||s[i]=='\r'||s[i]=='\n')) ++i;
    }

    bool parseValue(Value& out) {
        skipWs();
        if (i >= s.size()) return fail("unexpected end");
        char c = s[i];
        if (c == '{') return parseObject(out);
        if (c == '[') return parseArray(out);
        if (c == '"') { out.type = Value::String; return parseString(out.str); }
        if (c == 't') { if (s.compare(i,4,"true")==0)  { i+=4; out.type=Value::Bool; out.boolean=true;  return true; } return fail("bad literal"); }
        if (c == 'f') { if (s.compare(i,5,"false")==0) { i+=5; out.type=Value::Bool; out.boolean=false; return true; } return fail("bad literal"); }
        if (c == 'n') { if (s.compare(i,4,"null")==0)  { i+=4; out.type=Value::Null; return true; } return fail("bad literal"); }
        if (c=='-'||(c>='0'&&c<='9')) return parseNumber(out);
        return fail("unexpected char");
    }

    bool parseObject(Value& out) {
        out.type = Value::Obj;
        ++i; // {
        skipWs();
        if (i < s.size() && s[i] == '}') { ++i; return true; }
        for (;;) {
            skipWs();
            if (i >= s.size() || s[i] != '"') return fail("expected key string");
            std::string key;
            if (!parseString(key)) return false;
            skipWs();
            if (i >= s.size() || s[i] != ':') return fail("expected ':'");
            ++i;
            Value v;
            if (!parseValue(v)) return false;
            out.obj.emplace_back(std::move(key), std::move(v));
            skipWs();
            if (i < s.size() && s[i] == ',') { ++i; continue; }
            if (i < s.size() && s[i] == '}') { ++i; return true; }
            return fail("expected ',' or '}'");
        }
    }

    bool parseArray(Value& out) {
        out.type = Value::Arr;
        ++i; // [
        skipWs();
        if (i < s.size() && s[i] == ']') { ++i; return true; }
        for (;;) {
            Value v;
            if (!parseValue(v)) return false;
            out.arr.push_back(std::move(v));
            skipWs();
            if (i < s.size() && s[i] == ',') { ++i; continue; }
            if (i < s.size() && s[i] == ']') { ++i; return true; }
            return fail("expected ',' or ']'");
        }
    }

    bool parseString(std::string& out) {
        ++i; // "
        out.clear();
        while (i < s.size()) {
            unsigned char c = static_cast<unsigned char>(s[i]);
            if (c == '"') { ++i; return true; }
            if (c == '\\') {
                ++i;
                if (i >= s.size()) return fail("bad escape");
                char e = s[i++];
                switch (e) {
                    case '"':  out += '"';  break;
                    case '\\': out += '\\'; break;
                    case '/':  out += '/';  break;
                    case 'b':  out += '\b'; break;
                    case 'f':  out += '\f'; break;
                    case 'n':  out += '\n'; break;
                    case 'r':  out += '\r'; break;
                    case 't':  out += '\t'; break;
                    case 'u': {
                        if (i + 4 > s.size()) return fail("bad \\u");
                        unsigned cp = 0;
                        for (int k = 0; k < 4; ++k) {
                            char h = s[i + k];
                            cp <<= 4;
                            if (h >= '0' && h <= '9') cp |= h - '0';
                            else if (h >= 'a' && h <= 'f') cp |= h - 'a' + 10;
                            else if (h >= 'A' && h <= 'F') cp |= h - 'A' + 10;
                            else return fail("bad hex in \\u");
                        }
                        i += 4;
                        // 简化处理：BMP 内编码为 UTF-8；代理对按 UTF-16 位序直接编码
                        if (cp < 0x80) out += static_cast<char>(cp);
                        else if (cp < 0x800) {
                            out += static_cast<char>(0xC0 | (cp >> 6));
                            out += static_cast<char>(0x80 | (cp & 0x3F));
                        } else {
                            out += static_cast<char>(0xE0 | (cp >> 12));
                            out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
                            out += static_cast<char>(0x80 | (cp & 0x3F));
                        }
                        break;
                    }
                    default: return fail("unknown escape");
                }
                continue;
            }
            if (c < 0x20) return fail("raw control char in string");
            out += static_cast<char>(c);
            ++i;
        }
        return fail("unterminated string");
    }

    bool parseNumber(Value& out) {
        size_t start = i;
        if (i < s.size() && s[i] == '-') ++i;
        while (i < s.size() && s[i] >= '0' && s[i] <= '9') ++i;
        if (i < s.size() && s[i] == '.') { ++i; while (i < s.size() && s[i] >= '0' && s[i] <= '9') ++i; }
        if (i < s.size() && (s[i]=='e'||s[i]=='E')) {
            ++i;
            if (i < s.size() && (s[i]=='+'||s[i]=='-')) ++i;
            while (i < s.size() && s[i] >= '0' && s[i] <= '9') ++i;
        }
        if (i == start) return fail("bad number");
        out.type = Value::Number;
        out.number = std::strtod(s.substr(start, i - start).c_str(), nullptr);
        return true;
    }
};

// 解析整个字符串；失败返回 false 并把原因写入 err
inline bool parse(const std::string& text, Value& out, std::string& err) {
    Parser p(text);
    if (!p.parseValue(out)) { err = p.error; return false; }
    p.skipWs();
    if (p.i != text.size()) { err = "trailing content at offset " + std::to_string(p.i); return false; }
    return true;
}

} // namespace mj
