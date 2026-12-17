function money2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

export function parseOffPercent(pack) {
  if (pack?.offPercent !== '' && pack?.offPercent != null && Number.isFinite(Number(pack.offPercent))) {
    return Math.max(0, Math.min(99, Number(pack.offPercent)));
  }
  const match = String(pack?.offLabel || pack?.saveLabel || '').match(/(\d+(?:\.\d+)?)\s*%/);
  if (!match) return 0;
  return Math.max(0, Math.min(99, Number(match[1])));
}

export function calcWasPrice(price, offPercent) {
  const selling = money2(price);
  const off = Number(offPercent) || 0;
  if (selling <= 0 || off <= 0 || off >= 100) return '';
  return money2(selling / (1 - off / 100)).toFixed(2);
}

export function calcOffPercent(wasPrice, price) {
  const was = money2(wasPrice);
  const selling = money2(price);
  if (was <= 0 || selling <= 0 || selling >= was) return 0;
  return Math.round(((was - selling) / was) * 100);
}

export function normalizeRefillPackOffer(pack = {}) {
  const price = money2(pack.price);
  let was = money2(pack.wasPrice);
  let off = parseOffPercent(pack);

  if (was > price && price > 0) {
    off = calcOffPercent(was, price);
  } else if (off > 0 && price > 0) {
    was = money2(calcWasPrice(price, off));
  } else {
    was = 0;
    off = 0;
  }

  return {
    ...pack,
    price,
    wasPrice: was > price ? money2(was).toFixed(2) : '',
    offPercent: off > 0 ? off : '',
    offLabel: off > 0 ? `${off}% OFF` : '',
  };
}
