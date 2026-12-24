"""小台股：逐日抓證交所「漲跌證券數合計」（股票欄），給 Zweig 廣度推力回測用。
依序抓、不平行；被限流就退避，連續被擋太多次就停。可中斷續跑。
用法：python3 breadth/fetch.py <間隔秒數> <最長執行秒數>
"""
import json, os, re, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
IDX, OUT = os.path.join(HERE, 'official.json'), os.path.join(HERE, 'breadth.json')
GAP, LIMIT = float(sys.argv[1]), float(sys.argv[2])
MAX_BLOCKED_IN_A_ROW = 7
BASE = 'https://www.twse.com.tw/rwd/zh/'
T0 = time.time()
stat = {'ok': 0, 'blocked': 0}


def load(p):
    return json.load(open(p)) if os.path.exists(p) else {}


def save(p, o):
    with open(p + '.tmp', 'w') as f:
        json.dump(dict(sorted(o.items())), f, ensure_ascii=False)
    os.replace(p + '.tmp', p)


idx, br = load(IDX), load(OUT)


def stop(why):
    save(IDX, idx); save(OUT, br)
    print('STOP', why, 'days', len(br), stat, int(time.time() - T0), 's', flush=True)
    sys.exit(0)


def get(path):
    wait, row = 30, 0
    while True:
        if time.time() - T0 > LIMIT:
            stop('time limit')
        time.sleep(GAP)
        raw = subprocess.run(['curl', '-s', '--compressed', '-m', '40', BASE + path], capture_output=True).stdout
        try:
            j = json.loads(raw.decode('utf8', 'replace'))
            stat['ok'] += 1
            return j
        except ValueError:
            stat['blocked'] += 1; row += 1
            print('blocked', path[-45:], 'wait', wait, stat, flush=True)
            if row >= MAX_BLOCKED_IN_A_ROW:
                stop('blocked')
            time.sleep(wait); wait = min(wait * 2, 900)


def num(s):
    return float(s.replace(',', ''))


def month(ym):
    # 官方收盤與交易日；最新月份會變，所以每次重抓
    if ym != '202612' and any(k.startswith(ym) for k in idx):
        return
    for r in get(f'TAIEX/MI_5MINS_HIST?date={ym}01&response=json').get('data', []):
        y, m, d = r[0].strip().split('/')
        idx[f'{int(y) + 1911}{m}{d}'] = [num(x) for x in r[1:5]]


def day(d):
    if d in br:
        return
    old = d < '20110801'  # 之前沒有漲跌家數表，改數個股收盤
    j = get(f'afterTrading/MI_INDEX?date={d}&type={"ALLBUT0999" if old else "MS"}&response=json')
    br[d] = None
    for t in j.get('tables', []):
        title = t.get('title') or ''
        if '漲跌證券數' in title:
            v = [int(num(re.match(r'[\d,]+', r[2])[0])) for r in t['data'][:3]]
            br[d] = {'src': 'MS', 'u': v[0], 'd': v[1], 'f': v[2]}
            return
        if '每日收盤行情' in title:
            c = {'src': 'ALL', 'u': 0, 'd': 0, 'f': 0}
            for r in t['data']:
                if not re.fullmatch(r'[1-9]\d{3}', r[0].strip()):
                    continue
                sign = re.sub(r'<[^>]*>', '', r[9]).strip()
                c['u' if sign == '+' else 'd' if sign == '-' else 'f'] += 1
            br[d] = c
    if br[d] is None:
        print('NO DATA', d, j.get('stat'), flush=True)


for y in range(2026, 2007, -1):
    for m in range(12, 0, -1):
        ym = f'{y}{m:02d}'
        month(ym)
        for d in sorted((k for k in idx if k.startswith(ym)), reverse=True):
            day(d)
        save(IDX, idx); save(OUT, br)
        print(ym, len(br), stat, int(time.time() - T0), 's', flush=True)
stop('DONE')
