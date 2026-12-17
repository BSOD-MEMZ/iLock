"""Tests for blocklist helpers."""
from __future__ import annotations

from ilock_server import blocklist as bl


def test_normalize_pattern():
    assert bl.normalize_pattern("www.bilibili.com") == "bilibili.com"
    assert bl.normalize_pattern("https://www.douyin.com/video/123") == "douyin.com"
    assert bl.normalize_pattern(" http://user@Sub.Example.COM:8080/path?q=1 ") == "sub.example.com"
    assert bl.normalize_pattern("*.qq.com") == "qq.com"
    assert bl.normalize_pattern("# comment") is None
    assert bl.normalize_pattern("localhost") is None
    assert bl.normalize_pattern("") is None
    assert bl.normalize_pattern("bad host.com") is None
    assert bl.normalize_pattern("1.2.3.4") == "1.2.3.4"
    assert bl.normalize_pattern("a..b.com") is None


def test_normalize_patterns_dedupes_and_caps():
    out = bl.normalize_patterns(["bilibili.com", "www.bilibili.com", "douyin.com", "", "x"])
    assert out == ["bilibili.com", "douyin.com"]
    many = [f"site{i}.com" for i in range(700)]
    assert len(bl.normalize_patterns(many)) == 500


def test_host_matches():
    pats = ["bilibili.com", "qq.com"]
    assert bl.host_matches("bilibili.com", pats) == "bilibili.com"
    assert bl.host_matches("www.bilibili.com", pats) == "bilibili.com"
    assert bl.host_matches("live.bilibili.com", pats) == "bilibili.com"
    assert bl.host_matches("notbilibili.com", pats) is None
    assert bl.host_matches("bilibili.com.evil.cn", pats) is None
    assert bl.host_matches("https://www.qq.com/a/b", pats) == "qq.com"
    assert bl.host_matches("QQ.COM", pats) == "qq.com"
    assert bl.host_matches("", pats) is None


def test_normalize_host():
    assert bl.normalize_host("https://www.Example.com:443/x") == "example.com"
    assert bl.normalize_host("example.com.") == "example.com"
    assert bl.normalize_host(None) == ""


def test_extract_hosts():
    hosts = bl.extract_hosts("bilibili.com - 哔哩哔哩 (゜-゜)つロ 干杯~")
    assert "bilibili.com" in hosts
    assert bl.extract_hosts("hello world") == []
    assert bl.extract_hosts("Version 1.2.3") == []
