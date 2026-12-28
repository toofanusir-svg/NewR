# NewRDP v2

سیستم پشتیبانی و کنترل دسکتاپ از راه دور با معماری **۳ بخشی مستقل**، اتصال **P2P واقعی (UDP Hole Punching)**، رمزنگاری سرتاسری (**E2EE X25519 + XSalsa20-Poly1305**)، تایید اتصال کاربر هدف، کلیپ‌بورد خودکار دوطرفه و مدیریت فایل.

## معماری ۳ بخشی

1. **`server/` — سرور واسط لینوکس (Signaling + Auth + UDP Rendezvous + E2EE Relay Fallback):**
   - احراز هویت پشتیبان‌ها (`POST /api/login` با رمزنگاری `scrypt` و توکن HMAC)
   - کشف IP/Port عمومی همتایان روی UDP (`UDP Rendezvous`) برای سوراخ‌کردن NAT (مثل تورنت)
   - رله ترافیک رمزنگاری‌شده در صورت شکست P2P (پشت NAT های بسته/Symmetric)
2. **`agent/` — ایجنت خدمات‌دهنده (سیستم هدف - ویندوز و لینوکس):**
   - اتصال به سرور واسط و دریافت شماره ۹ رقمی
   - نمایش پنجره **تایید اتصال (Allow / Reject)** به کاربر با انتخاب سطح دسترسی (موس/کیبورد، کلیپ‌بورد، فایل)
   - ارسال فریم‌های Delta/Dirty-Rect پرسرعت روی پروتکل اختصاصی `NRP2`
3. **`controller/` — برنامه دسکتاپ کنترل‌گر (پشتیبان):**
   - لاگین با نام کاربری و رمز عبور پشتیبان
   - اتصال مستقیم **P2P (UDP)** به ایجنت + ارسال میانبرهای سیستمی (`Alt+Tab`، `TaskMgr` و...)
   - همگام‌سازی خودکار کلیپ‌بورد سیستم‌عامل و **فایل منیجر دوطرفه (آپلود/دانلود با SHA-256)**
4. **`shared/nrp_protocol.py`** — لایه پروتکل اختصاصی `NRP2` (E2EE، Hole Punching، کانال مطمئن با ACK/Retransmit و کانال ویدیوی کم‌تأخیر)

---

## ۱. نصب خودکار روی سرور لینوکس

```bash
sudo bash deploy/install.sh
```
برای پورت دلخواه و تعیین رمز عبور اولیه:
```bash
sudo bash deploy/install.sh --port 8080 --admin-user admin --admin-pass MyStrongPass
```
اسکریپت به‌صورت خودکار Node.js، وابستگی‌ها، سرویس `systemd` و قوانین فایروال (`TCP` و `UDP`) را تنظیم کرده و اطلاعات اتصال را نمایش می‌دهد.

**حذف (Uninstall):**
```bash
sudo bash /opt/newrdp/deploy/install.sh --uninstall
```
سرویس را متوقف، فایل unit را حذف، قوانین فایروال را پاک، و پوشه نصب را حذف می‌کند.

**نصب مجدد (Reinstall) — حذف کامل و نصب تازه:**
```bash
# حذف کامل (از جمله کاربران و داده‌ها)
sudo bash deploy/install.sh --reinstall --admin-pass NewPass

# حذف فایل‌ها ولی نگه‌داشتن کاربران و داده‌ها
sudo bash deploy/install.sh --reinstall --keep-data
```

مدیریت کاربران روی سرور:
```bash
# ایجاد مدیر
node /opt/newrdp/server/src/manage-users.js add-manager mgr1 Secret123

# ایجاد کاربر زیر یک مدیر
node /opt/newrdp/server/src/manage-users.js add-user mgr1 user1 UserPass

# تغییر محدودیت مدیر
node /opt/newrdp/server/src/manage-users.js set-limits mgr1 20 5

# تعویض کلید رمزگذاری مدیر
node /opt/newrdp/server/src/manage-users.js rotate-key mgr1

# تغییر رمز عبور
node /opt/newrdp/server/src/manage-users.js passwd user1 NewPass

# لیست همه کاربران
node /opt/newrdp/server/src/manage-users.js list
```

---

## ۲. اجرای ایجنت و کنترل‌گر

- **ایجنت (روی سیستم کاربر هدف):**
  ```bash
  cd agent
  pip install -r requirements.txt
  python agent.py --server ws://YOUR_SERVER:8080/ws
  ```
- **کنترل‌گر (روی سیستم پشتیبان):**
  ```bash
  cd controller
  pip install -r requirements.txt
  python controller.py --server http://YOUR_SERVER:8080
  ```
یا فایل‌های نصب خودکار `start-agent.*` / `start-controller.*` را از پنل وب سرور دانلود کنید.
