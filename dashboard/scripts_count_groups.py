#!/usr/bin/env python3
"""统计 AstrBot 的群聊数量。

兼容两个版本的表结构：
  v4.29  conversations(user_id)
  v4.30+ platform_message_history(user_id) / conversations_v3(umo)

输出一行 JSON，供 dashboard 解析。
"""
import sqlite3, json, sys

DB = "/AstrBot/data/data_v4.db"
out = {"groups": None, "groupsTotal": None}

try:
    cur = sqlite3.connect(DB).cursor()

    def has_table(t):
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (t,))
        return cur.fetchone() is not None

    n = None
    # v4.30+：conversations_v3 用 umo 存会话标识
    if has_table("conversations_v3"):
        try:
            cur.execute("SELECT COUNT(DISTINCT umo) FROM conversations_v3 WHERE umo LIKE '%GroupMessage%'")
            n = cur.fetchone()[0]
        except Exception:
            pass
    # v4.29：conversations 用 user_id
    if not n and has_table("conversations"):
        try:
            cur.execute("SELECT COUNT(DISTINCT user_id) FROM conversations WHERE user_id LIKE '%GroupMessage%'")
            n = cur.fetchone()[0]
        except Exception:
            pass
    if n is not None:
        out["groups"] = n

    # 历史消息里的群总数（更准，含已不活跃的群）
    if has_table("platform_message_history"):
        try:
            cur.execute("SELECT COUNT(DISTINCT user_id) FROM platform_message_history WHERE user_id LIKE '%GroupMessage%'")
            out["groupsTotal"] = cur.fetchone()[0]
        except Exception:
            pass

except Exception as e:
    out["error"] = str(e)

print(json.dumps(out))
