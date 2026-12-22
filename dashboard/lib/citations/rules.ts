import type { BucketRule } from "./types";

export const CATEGORY_LABELS: Record<string, string> = {
  NEUTRAL: "중립",
  BRAND_ONLY: "브랜드 지명",
  COMP_ONLY: "경쟁사 대안",
  H2H: "직접 비교",
};

// 채널 유형 = "매체 성격" 단일 축(MECE·범용). 플랫폼 이름이 아니라 매체의 1차 성격으로 분류.
// 소속(자사/경쟁사/외부)은 별도 축, 글 형태(form)도 별도 축 — 서로 직교.
// 한국 플랫폼(네이버블로그·카페 등)은 보편 상위(블로그·커뮤니티)의 하위로 흡수.
// 'official'(공식·1차)은 호스트만으로 판정 불가 → 본 loop에서 소속/기관 여부로 부여.
export const RULES: BucketRule[] = [
  {
    key: "official",
    label: "공식·1차",
    hosts: [
      // 인용에서 반복 등장하는 브랜드/인증 주체 공식몰. 자사/경쟁사 외 제3 브랜드도 1차 출처로 분류.
      "cerave.com", "laroche-posay.us", "laroche-posay.com",
      "pacificabeauty.com", "elfcosmetics.com", "paulaschoice.com",
      "theordinary.com", "deciem.com", "drunkelephant.com",
      "firstaidbeauty.com", "tower28beauty.com", "youthtothepeople.com",
      "beautyofjoseon.com", "roundlab.com", "roundlab.co.kr",
      "anua.kr", "anua.us", "torriden.com", "dr-g.co.kr",
      "aestura.com", "beplain.co.kr", "innisfree.com",
      "kravebeauty.com", "purito.com", "klairscosmetics.com",
      "klairs.com", "klairs.co.kr", "aromatica.co", "aromatica.co.kr",
      "global.aromatica.co", "company.aromatica.co", "aromaticacom.com",
      "arencia.com", "arencia.us", "example-skincare.example", "example-skincare.com",
      "cosrx.com", "supergoop.com", "drjart.com", "theinkeylist.com",
      "skin1004.com", "haruharuwonder.com", "isntree.com", "illiyoon.com",
      "anua.com", "sulwhasoo.com", "cocokind.com", "ethique.com",
      "aveneusa.com", "glowrecipe.com", "whamisa.us", "tocobo.us",
      "laneige.com", "freshian.com", "beontime-cos.com", "viegano.com",
      "reshlab.com", "summerfridays.com", "coola.com", "curel.com",
      "upcirclebeauty.com", "versedskin.com", "acure.com", "vanicream.com",
      "amorepacific.com", "apgroup.com", "kaine.com", "aveda.com", "axis-y.com",
      "a-sno.com", "cetaphil-me.com", "drhauschka.com", "ecos.com",
    ],
  },
  { key: "video", label: "동영상", hosts: ["youtube.com", "youtu.be", "vimeo.com"] },
  {
    key: "social",
    label: "SNS",
    hosts: [
      "instagram.com", "x.com", "twitter.com", "threads.net",
      "tiktok.com", "facebook.com", "fb.com", "pinterest.com",
    ],
  },
  {
    key: "blog",
    label: "블로그",
    hosts: [
      "blog.naver.com", "post.naver.com", "tistory.com",
      "brunch.co.kr", "medium.com", "velog.io", "wordpress.com",
      "blogspot.com", "apartstyle.com", "somibeya.com", "jaenung.net",
    ],
  },
  {
    key: "community",
    label: "커뮤니티·Q&A",
    hosts: [
      "cafe.naver.com", "kin.naver.com",
      "dcinside.com", "fmkorea.com", "ruliweb.com", "instiz.net",
      "theqoo.net", "clien.net", "bobaedream.co.kr", "ppomppu.co.kr",
      "todayhumor.co.kr", "82cook.com", "etoland.co.kr", "humoruniv.com",
      "a-ha.io", "mlbpark.donga.com", "reddit.com", "quora.com", "cafe.daum.net",
    ],
  },
  {
    key: "news",
    label: "뉴스·언론",
    hosts: [
      // 종합 일간/방송/통신
      "chosun.com", "health.chosun.com", "joongang.co.kr", "donga.com",
      "hankyung.com", "hani.co.kr", "khan.co.kr", "seoul.co.kr",
      "mk.co.kr", "mt.co.kr", "asiae.co.kr", "heraldcorp.com",
      "koreaherald.com", "koreatimes.co.kr", "ytn.co.kr", "kbs.co.kr",
      "mbc.co.kr", "sbs.co.kr", "jtbc.co.kr", "sbsbiz.co.kr",
      "ohmynews.com", "newsis.com", "yna.co.kr", "newspim.com",
      "fnnews.com", "etnews.com", "edaily.co.kr", "sedaily.com",
      "newdaily.co.kr", "newstomato.com", "newsway.co.kr", "newsen.com",
      "news1.kr", "starnewskorea.com", "tenasia.co.kr", "heraldpop.com",
      "isplus.com", "xportsnews.com", "wikitree.co.kr", "esocialtimes.com",
      "fntimes.com", "news.naver.com", "etoday.co.kr", "dailian.co.kr",
      "tnnews.co.kr", "businesswire.com",
      // 의약/건강 전문지
      "kormedi.com", "medicaltoday.co.kr", "medicaltimes.com", "monews.co.kr",
      "rapportian.com", "docdocdoc.co.kr", "dailymedi.com", "medipana.com",
      "hidoc.co.kr", "dailydental.co.kr", "100ssd.co.kr",
      // 매거진/전문지 (구 fashion_media 흡수)
      "fashionbiz.co.kr", "hypebeast.com", "magazine.musinsa.com",
      "eyesmag.com", "wwdkorea.com", "vogue.co.kr", "elle.co.kr",
      "harpersbazaar.co.kr", "dazedkorea.com", "allurekorea.com",
      "allure.com", "marieclairekorea.com", "marieclaire.com",
      "whowhatwear.com", "byrdie.com", "cosmopolitan.com",
      "refinery29.com", "instyle.com", "wkorea.com", "campaigninsight.co.kr",
      "cosinkorea.com", "theguru.co.kr", "prnewswire.com", "vegannews.co.kr",
      "beautynury.com", "happi.com", "thegoodtrade.com", "mdilbo.com",
      "coveteur.com", "cosmorning.com", "minishnewsroom.com", "k-health.com",
      "gogumacider.com", "knokglobal.com", "theskinspecial.com",
      "nextpangaea.com", "donghaemul.com", "ziyega.com", "beautyexpo.kr",
      "brikorea.com", "fpost.co.kr", "theguardian.com", "tatlerasia.com",
      "theethicalist.com",
    ],
  },
  {
    key: "review",
    label: "리뷰·평점",
    hosts: [
      "glowpick.com", "hwahae.co.kr", "hwahae.com", "unpa.me",
      "incidecoder.com", "skinsort.com", "cosdna.com", "skincarisma.com",
    ],
  },
  {
    key: "commerce",
    label: "커머스",
    hosts: [
      "coupang.com", "11st.co.kr", "gmarket.co.kr", "auction.co.kr",
      "oliveyoung.co.kr", "smartstore.naver.com", "shopping.naver.com",
      "global.oliveyoung.com", "m.oliveyoung.co.kr", "us.oliveyoung.com",
      "ssg.com", "emart.ssg.com", "homeplus.co.kr", "interpark.com",
      "lotteon.com", "kakaomakers.com", "wadiz.kr", "tmon.co.kr", "costco.co.kr",
      "wemakeprice.com", "ssense.com", "musinsa.com", "wconcept.co.kr",
      "chicor.com", "gift.kakao.com", "ssfshop.com", "kurly.com", "amoremall.com",
      // 글로벌/뷰티 커머스
      "amazon.com", "amazon.co.jp", "amazon.co.uk", "amazon.ca", "amazon.de",
      "sephora.com", "sephora.co.kr", "iherb.com", "stylekorean.com",
      "yesstyle.com", "jolse.com", "sokoglam.com", "ulta.com",
      "target.com", "walmart.com", "lookfantastic.com", "cultbeauty.com",
      "beautybay.com", "revolve.com", "shopify.com", "myshopify.com",
      "stylevana.com", "koreanskincare.com", "haniseoul.com", "skinorea.com",
      "kbeautyworld.com", "biggreensmile.com", "dodoskin.com",
      "athebeautyglobal.com", "littlewonderland.nl", "yepposoonsoo.se",
      "littlewonderland.eu", "olivekollection.com", "bloomingkoco.com",
      "oo35mm.com", "rei.com", "hemekolab.com", "lottedfs.com", "onemd.ro",
      "tumblbug.com",
      // 가격비교·종합몰·서점
      "danawa.com", "enuri.com", "kyobobook.co.kr", "aladin.co.kr", "tradeinn.com",
    ],
  },
  {
    // 포털 아그리게이터 — 한 호스트에 뉴스·블로그·매거진이 재유통되어 단일 유형으로 못 가림.
    key: "portal",
    label: "포털",
    hosts: [
      "google.com", "google.co.kr", "google.co.jp", "google.co.uk",
      "bing.com", "search.yahoo.com", "yahoo.com", "duckduckgo.com",
      "naver.com", "search.naver.com", "m.search.naver.com",
      "daum.net", "search.daum.net",
      "v.daum.net", "news.daum.net", "media.daum.net", "sports.daum.net", "entertain.daum.net",
      "nate.com", "news.nate.com", "zum.com", "news.zum.com",
    ],
  },
  {
    key: "reference",
    label: "백과·레퍼런스",
    hosts: [
      "namu.wiki", "wikipedia.org", "wikidata.org",
      "bcorporation.net", "aad.org", "ewg.org", "fda.gov",
      "cosmos-standard.org", "ecocert.com", "leapingbunny.org",
      "healthline.com", "clevelandclinic.org", "webmd.com", "mayoclinic.org",
      "medlineplus.gov", "health.kr", "terracycle.com", "crueltyfreekitty.com",
      "hstarclinic.com", "nationaleczema.org", "kosmba.or.kr", "slideshare.net",
      "vegansociety.com", "peta.org",
    ],
  },
];

// 공식·1차로 볼 기관/공공 호스트 (소속 외에 기관 도메인도 1차 출처로 본다).
export function isInstitutionalHost(host: string): boolean {
  return /(?:^|\.)(go\.kr|or\.kr|re\.kr|ac\.kr|gov|edu)$/.test(host);
}

// 호스트 목록에 없는 롱테일 도메인을 URL/호스트 패턴으로 추정 분류 → '기타' 최소화.
// RULES(명시 목록)에서 etc 로 떨어진 경우에만 보조로 적용. label 은 RULES 와 동일하게 유지.
export function heuristicBucket(
  host: string,
  url: string,
  title: string,
): { key: string; label: string } | null {
  const text = `${safeDecodedUrlText(url)} ${title}`.toLowerCase();
  const h = host;
  if (/(youtu|vimeo)/.test(h) || /(?:^|\.)tv\./.test(h) || /\/(watch|shorts|reels?|video|clip)(\/|\?|$)/.test(text)) {
    return { key: "video", label: "동영상" };
  }
  if (/(instagram|twitter|tiktok|facebook|threads|pinterest|x\.com)/.test(h)) {
    return { key: "social", label: "SNS" };
  }
  if (
    /(glowpick|hwahae|unpa|incidecoder|skinsort|cosdna|skincarisma|ethicalelephant|findthisbest)/.test(h) ||
    /(리뷰|평점|후기|ratings?|reviews?)/.test(text)
  ) {
    return { key: "review", label: "리뷰·평점" };
  }
  if (/(?:^|\.)(blog|tistory|brunch|wordpress|medium|velog|blogspot)/.test(h) || /\/(blog|entry|posts?)(\/|\?|$)/.test(text)) {
    return { key: "blog", label: "블로그" };
  }
  if (
    /(shop|store|mall|smartstore|danawa|enuri|kyobobook|amazon|sephora|iherb|stylekorean|yesstyle|jolse|sokoglam|ulta|walmart|target|oliveyoung)/.test(h) ||
    /(product_no|goods_no|itemid|modelno|pcode|it_id|\/product|\/products|\/goods|\/collections?|\/dp\/|\/item|\/shop\/)/.test(text)
  ) {
    return { key: "commerce", label: "커머스" };
  }
  if (
    /(?:^|\.)(google|bing|yahoo|duckduckgo|naver|daum|nate|zum)\./.test(h) ||
    /(\/search|[?&]q=|[?&]query=|검색결과|통합검색)/.test(text)
  ) {
    return { key: "portal", label: "포털" };
  }
  if (/(news|press|media|times|daily|ilbo|sisa|herald|journal|forbes|guardian|vogue|elle|bazaar|allure|byrdie|tatler|refinery|instyle|cosmopolitan|marieclaire|magazine)/.test(h) || /\/(article|news|newsview|view\.php)/.test(text)) {
    return { key: "news", label: "뉴스·언론" };
  }
  if (/(cafe|forum|community|board|bbs)/.test(h) || /(\/bbs\/|\/board|viewtopic|\/forum|\/qna|\/question)/.test(text)) {
    return { key: "community", label: "커뮤니티·Q&A" };
  }
  if (/(wiki|namu|dict|bcorporation|aad|ewg|ecocert|leapingbunny|cosmos-standard)/.test(h) || /\/wiki\//.test(text) || isInstitutionalHost(h)) {
    // 위키·사전 + 기관·학술·공공(.go.kr·.ac.kr 등, 예: kci.go.kr 학술 인용 색인) = 레퍼런스
    return { key: "reference", label: "백과·레퍼런스" };
  }
  return null;
}

// 콘텐츠 유형(범용·MECE) — "어떤 형식/의도의 글인가". 채널(어디)과 직교.
export const FORM_META: Record<string, { label: string; why: string; playbook: string }> = {
  ranked_list: {
    label: "랭킹·추천 리스트",
    why: "AI가 '추천 N선·베스트' 형식의 큐레이션을 그대로 후보군으로 가져옵니다.",
    playbook: "우리 제품이 들어간 추천 리스트·N선 콘텐츠를 확보하거나 직접 발행하세요.",
  },
  comparison: {
    label: "비교",
    why: "경쟁 제품과의 'A vs B' 비교에서 AI가 우열·차이를 끌어옵니다.",
    playbook: "우리 vs 경쟁사 비교 허브(표·FAQ)를 만들어 비교 질문을 선점하세요.",
  },
  detail: {
    label: "상품 상세",
    why: "PDP에서 가격·사양·구성을 확인할 때 바로 인용됩니다.",
    playbook: "PDP 상단에 사양·사용상황·비교 FAQ를 문장형으로 보강하세요.",
  },
  catalog: {
    label: "카탈로그·목록",
    why: "카테고리·컬렉션 목록에서 라인업·선택지를 끌어옵니다.",
    playbook: "카테고리 랜딩에 명확한 분류·요약 문장을 넣어 인용 가능성을 높이세요.",
  },
  pricing: {
    label: "가격·구매처",
    why: "가격비교·최저가·구매처 정보를 확인할 때 참조됩니다.",
    playbook: "공식 가격·구매처 안내를 정돈하고 가격비교 매체 노출을 관리하세요.",
  },
  guide: {
    label: "가이드·문서",
    why: "사용법·방법·매뉴얼처럼 판단을 돕는 정보를 끌어옵니다.",
    playbook: "사용법·선택 기준·체크리스트 가이드를 공식 페이지로 발행하세요.",
  },
  editorial: {
    label: "에디토리얼",
    why: "기사·리뷰·블로그 글에서 신뢰도·맥락을 검증할 때 쓰입니다.",
    playbook: "핵심 포지셔닝·인증·후기가 담긴 기사/리뷰를 확보하세요.",
  },
  homepage: {
    label: "브랜드 홈",
    why: "브랜드 홈페이지·소개에서 정체성·공식성을 확인합니다.",
    playbook: "홈·About에 한 줄 정의·핵심 강점을 구조화해 두세요.",
  },
  etc: {
    label: "기타",
    why: "명확히 분류되지 않지만 반복 참조된 페이지입니다.",
    playbook: "반복 인용되는 제목·질문 의도를 보고 같은 주제의 공식 콘텐츠를 만드세요.",
  },
};

export const TOPIC_RULES: { key: string; label: string; keywords: string[] }[] = [
  {
    key: "material_quality",
    label: "소재/품질",
    keywords: [
      "소재", "원단", "울", "코튼", "면", "니트", "내구", "보풀", "세탁",
      "품질", "기능성", "저자극", "무알코올", "인증", "허가", "FDA", "효과",
      "임상", "성분", "프로폴리스", "EMS",
    ],
  },
  {
    key: "price_value",
    label: "가격/가성비",
    keywords: ["가격", "예산", "가성비", "세일", "할인", "만원", "정가", "최저가", "price", "sale"],
  },
  {
    key: "style_fit",
    label: "핏/스타일",
    keywords: [
      "핏", "실루엣", "오버핏", "크롭", "와이드", "스타일", "코디", "룩",
      "미니멀", "데일리", "컨템포러리", "캐주얼", "티셔츠", "맨투맨",
    ],
  },
  {
    key: "review_trust",
    label: "후기/신뢰",
    keywords: ["후기", "리뷰", "만족", "후회", "실착", "사용기", "평가", "review"],
  },
  {
    key: "usage_context",
    label: "사용 상황",
    keywords: [
      "출근", "직장인", "가족", "선물", "환갑", "재택", "입문", "처음",
      "여행", "취준생", "산후", "아파트", "부모", "어머니", "남편",
    ],
  },
  {
    key: "brand_story",
    label: "브랜드/입점 정보",
    keywords: ["브랜드", "소개", "스토리", "헤리티지", "매장", "입점", "stockist", "about", "store"],
  },
  {
    key: "ranking_alternative",
    label: "추천/비교",
    keywords: ["추천", "대안", "비교", "vs", "랭킹", "top", "alternative", "best"],
  },
];

export const EVIDENCE_POINT_RULES: {
  key: string;
  label: string;
  keywords: string[];
  whyItGetsCited: string;
  howToReplicate: string;
}[] = [
  {
    key: "style_fit",
    label: "핏/스타일 적합성",
    keywords: [
      "핏", "실루엣", "오버핏", "박시", "크롭", "와이드", "스타일", "코디",
      "룩", "무드", "미니멀", "베이직", "데일리", "무난", "튀는", "깔끔",
      "오피스", "출근룩", "톤", "색상",
    ],
    whyItGetsCited: "AI가 사용자의 취향이나 상황에 맞는지 판단할 때, 페이지의 스타일 설명과 제품 맥락을 근거로 붙입니다.",
    howToReplicate: "제목과 첫 문단에 스타일 키워드, 추천/비추천 대상, 코디 상황을 문장으로 명확히 넣으세요.",
  },
  {
    key: "material_quality",
    label: "소재/성분/품질 근거",
    keywords: [
      "소재", "원단", "성분", "울", "코튼", "면", "니트", "내구", "보풀",
      "세탁", "품질", "기능성", "저자극", "무알코올", "인증", "허가",
      "FDA", "효과", "임상", "검증", "프로폴리스", "EMS",
    ],
    whyItGetsCited: "성능, 안전성, 내구성처럼 주장에 근거가 필요한 질문에서 AI가 구체 스펙을 찾는 포인트입니다.",
    howToReplicate: "소재/성분/기술을 표로 정리하고, 검증 근거와 사용상 주의점을 FAQ 형태로 함께 적으세요.",
  },
  {
    key: "price_value",
    label: "가격/가성비 판단",
    keywords: [
      "가격", "예산", "가성비", "비싸", "저렴", "할인", "세일", "정가",
      "최저가", "만원", "원대", "구성품", "price", "sale",
    ],
    whyItGetsCited: "사용자가 살지 말지 망설일 때 AI가 가격대와 납득 근거를 확인하는 데 쓰입니다.",
    howToReplicate: "가격대별 추천 기준, 구성품, 비싸게 느껴지는 이유, 예산별 대안을 한 화면에 정리하세요.",
  },
  {
    key: "usage_context",
    label: "사용 상황/대상 적합성",
    keywords: [
      "직장인", "취준생", "출근", "면접", "학교", "카페", "가족", "선물",
      "환갑", "입문", "처음", "여행", "산후", "부모", "어머니", "남편",
      "사용자", "상황", "대상",
    ],
    whyItGetsCited: "AI가 '누구에게 맞는가'를 답할 때 상황 키워드가 있는 출처를 근거로 삼습니다.",
    howToReplicate: "페르소나별 추천/비추천, 사용 장면, 실패 조건을 FAQ와 비교표로 쪼개어 작성하세요.",
  },
  {
    key: "official_lineup",
    label: "공식 제품/라인업 확인",
    keywords: [
      "공식", "제품", "상품", "라인", "라인업", "컬렉션", "카테고리",
      "대표", "판매", "스토어", "온라인 스토어", "product", "collection",
    ],
    whyItGetsCited: "AI가 실제 판매 제품, 대표 라인, 카테고리 존재 여부를 확인할 때 공식성 있는 페이지를 붙입니다.",
    howToReplicate: "대표 제품, 카테고리, 가격대, 한 줄 설명을 HTML 본문에 구조화하고 내부 링크를 촘촘히 연결하세요.",
  },
  {
    key: "brand_authority",
    label: "브랜드 정체성/공식성",
    keywords: [
      "브랜드", "소개", "스토리", "헤리티지", "정체성", "철학", "about",
      "company", "공식", "stockist", "입점", "매장", "판매처",
    ],
    whyItGetsCited: "AI가 브랜드의 성격, 신뢰도, 공식 판매처를 확인할 때 About/stockist류 페이지를 근거로 삼습니다.",
    howToReplicate: "About, stockist, 대표 라인, 언론/인증/수상 근거를 한 페이지에서 최신 상태로 제공하세요.",
  },
  {
    key: "review_trust",
    label: "후기/실사용 신뢰",
    keywords: [
      "후기", "리뷰", "실착", "사용기", "만족", "불만", "재구매", "평가",
      "장점", "단점", "후회", "review",
    ],
    whyItGetsCited: "구매 불안, 장기 사용감, 실제 만족도를 답할 때 AI가 실사용 맥락이 있는 글을 선호합니다.",
    howToReplicate: "좋은 후기와 나쁜 후기를 함께 요약하고, 3개월/6개월 뒤 체크 포인트를 문장형으로 정리하세요.",
  },
  {
    key: "comparison_decision",
    label: "비교/대안 선택 기준",
    keywords: [
      "비교", "대안", "추천", "vs", "차이", "무엇을 고를까", "어디가",
      "더 낫", "정답", "선택", "기준", "ranking", "alternative", "best",
    ],
    whyItGetsCited: "AI가 최종 추천을 만들 때, 선택 기준과 대안 관계를 설명한 출처를 판단 틀로 씁니다.",
    howToReplicate: "경쟁사명 포함 비교표, 선택 기준, 예외 조건, 추천 대상/비추천 대상을 한 글 안에 넣으세요.",
  },
  {
    key: "risk_condition",
    label: "주의점/실패 조건",
    keywords: [
      "주의", "실패", "부담", "걱정", "어렵", "맞지", "비추천", "제외",
      "단점", "불만", "후회", "리스크", "예외",
    ],
    whyItGetsCited: "AI가 무조건 추천하지 않고 조건부로 답해야 할 때, 단점과 예외가 있는 출처를 신뢰합니다.",
    howToReplicate: "추천 이유만 쓰지 말고 안 맞는 사람, 실패 조건, 구매 전 확인 질문을 별도 섹션으로 두세요.",
  },
  {
    key: "external_authority",
    label: "외부 매체/전문성 신호",
    keywords: [
      "기사", "보도", "매체", "전문", "트렌드", "인터뷰", "선정", "수상",
      "랭킹", "발표", "news", "magazine",
    ],
    whyItGetsCited: "AI가 브랜드의 주장을 제3자 신뢰 신호로 보강할 때 기사와 전문 매체를 붙입니다.",
    howToReplicate: "보도자료나 기고문에 카테고리 정의, 대표 제품명, 차별점, 숫자로 말할 수 있는 근거를 넣으세요.",
  },
  {
    key: "general_info",
    label: "일반 정보 근거",
    keywords: [],
    whyItGetsCited: "구체 포인트가 약하지만 AI가 반복적으로 참고한 정보성 출처입니다.",
    howToReplicate: "인용 문맥의 질문을 기준으로 제목, 첫 문단, FAQ를 더 명확한 답변형 구조로 바꾸세요.",
  },
];

export function bucketFor(host: string): { key: string; label: string } {
  for (const r of RULES) {
    if (r.hosts.some((h) => host === h || host.endsWith("." + h))) {
      return { key: r.key, label: r.label };
    }
  }
  return { key: "etc", label: "기타 정보 사이트" };
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// 유저별 서브도메인을 쓰는 멀티테넌트 플랫폼 — 도메인 순위에선 루트 하나로 묶는다.
// (예: abc.tistory.com · def.tistory.com → tistory.com)
// 주의: naver.com 류는 blog/cafe/news.naver 가 서로 다른 채널이라 절대 포함하지 않음.
export const COLLAPSE_ROOTS = [
  "tistory.com",
  "blogspot.com",
  "wordpress.com",
  "substack.com",
  "github.io",
  "livejournal.com",
  "wixsite.com",
];
export function groupingHost(host: string): string {
  for (const root of COLLAPSE_ROOTS) {
    if (host === root || host.endsWith("." + root)) return root;
  }
  return host;
}

export function safeDecodedUrlText(url: string): string {
  try {
    const u = new URL(url);
    return decodeURIComponent(`${u.hostname} ${u.pathname} ${u.search}`).toLowerCase();
  } catch {
    try {
      return decodeURIComponent(url).toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  }
}
