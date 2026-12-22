/**
 * 홈페이지 수정 항목의 고정 문구(순수). 진단 체크 id 를 병원장이 읽을 수 있는 말로 바꾼다.
 * 규칙: 쉬운 말, 효과·순위를 약속하지 않는다, AI 가 읽는다고 확인되지 않은 것을 단정하지 않는다,
 * 의료 주장·후기·전후 사진을 구조화 데이터나 문구로 넣으라고 권하지 않는다. (시험이 medical-rules 로 점검한다)
 */

export interface FixCopy {
  title: string;
  /** AI 답변에서 병원이 발견되는 데 어떤 영향이 있는지 */
  why: string;
  /** 무엇을 하면 되는지 */
  how: string;
  /** 웹 업체에 보내는 요청서용 작업 문장(업체가 할 일만, 고객 안내 없이). 업체 작업 항목에만 있다. */
  vendorHow?: string;
  /** 코드·서버·템플릿 작업이라 웹 업체가 해야 하는 항목 */
  forVendor: boolean;
  /** 같은 group 의 체크는 한 항목으로 묶는다 */
  group?: string;
  /** 고객에게 보일 항목이 아님(참고용 지표) */
  skip?: boolean;
}

export const UNVERIFIED_LABEL = "직접 확인 필요";

const V = true;
const C = false;

export const TECH_FIX_COPY: Record<string, FixCopy> = {
  https_enabled: {
    title: "홈페이지를 안전한 주소(https)로 열리게 하기",
    why: "안전하지 않은 주소는 방문자 브라우저에 경고가 뜰 수 있고, 검색과 AI 답변이 사이트를 참고할 때도 불리할 수 있습니다.",
    how: "웹 업체에 홈페이지가 https 주소로 정상 열리도록 보안 인증서 설정을 요청하세요.",
    forVendor: V,
  },
  http_to_https_redirect: {
    title: "옛 주소(http)로 들어와도 안전한 주소로 이동시키기",
    why: "같은 페이지가 두 주소로 나뉘어 보이면 검색과 AI 답변이 어느 쪽을 참고할지 헷갈릴 수 있습니다.",
    how: "웹 업체에 http 주소 접속 시 https 주소로 자동 이동하도록 설정해 달라고 요청하세요.",
    forVendor: V,
  },
  hsts: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  csp: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  x_frame_options: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  x_content_type_options: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  referrer_policy: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  permissions_policy: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  server_header_leak: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  cookie_flags: { title: "보안 설정", why: "", how: "", forVendor: V, group: "security" },
  robots_present: {
    title: "검색 로봇 안내 파일(robots.txt) 만들기",
    why: "이 파일이 없으면 검색 로봇에게 어디를 읽어도 되는지 알려 줄 수 없습니다. 있다고 해서 노출이 늘어난다고 단정할 수는 없습니다.",
    how: "웹 업체에 robots.txt 파일을 만들어 달라고 요청하세요.",
    forVendor: V,
  },
  robots_blocks_all: {
    title: "검색 로봇을 전부 막고 있는 설정 풀기",
    why: "모든 로봇의 접근을 막으면 검색과 AI 답변이 홈페이지 내용을 참고하기 어려워집니다.",
    how: "의도한 설정이 아니라면 웹 업체에 robots.txt 의 전체 차단 설정을 풀어 달라고 요청하세요.",
    forVendor: V,
  },
  robots_lists_sitemap: {
    title: "사이트 지도 위치를 robots.txt 에 적기",
    why: "사이트 지도 위치를 알려 두면 검색 로봇이 페이지 목록을 찾기 쉬워질 수 있습니다.",
    how: "웹 업체에 robots.txt 에 사이트 지도(sitemap.xml) 주소 한 줄을 추가해 달라고 요청하세요.",
    forVendor: V,
  },
  ai_search_crawler_access: {
    title: "AI 검색 로봇의 접근을 막고 있는지 점검하기",
    why: "AI 검색 서비스의 로봇이 막혀 있으면 홈페이지 내용이 답변 재료로 쓰이지 못할 수 있습니다. 어떤 AI 가 실제로 읽는지는 서비스마다 다르고 확인되지 않은 부분이 있습니다.",
    how: "웹 업체에 robots.txt 에서 AI 검색 로봇을 막은 규칙이 있는지 확인하고, 의도하지 않았다면 풀어 달라고 요청하세요.",
    forVendor: V,
  },
  ai_crawler_purpose_policy: {
    title: "AI 로봇 접근 정책을 목적별로 정리하기",
    why: "학습용과 검색 답변용 로봇을 구분하지 않고 한꺼번에 막으면 답변용 접근까지 막힐 수 있습니다.",
    how: "웹 업체와 상의해 막을 로봇과 허용할 로봇을 나누어 robots.txt 에 정리해 달라고 요청하세요.",
    forVendor: V,
  },
  llms_txt_present: {
    title: "AI 안내 파일(llms.txt) 추가 검토",
    why: "홈페이지를 소개하는 안내 파일입니다. 아직 모든 AI 가 읽는 것은 아니어서 도움이 되는 정도는 확인되지 않았습니다.",
    how: "여유가 있을 때 웹 업체에 llms.txt 파일 추가가 가능한지 문의하세요.",
    forVendor: V,
  },
  favicon_present: {
    title: "브라우저 탭 아이콘(파비콘) 넣기",
    why: "검색 결과와 브라우저에서 병원을 알아보기 쉽게 하는 작은 아이콘입니다.",
    how: "웹 업체에 병원 로고로 파비콘을 설정해 달라고 요청하세요.",
    forVendor: V,
  },
  sitemap_present: {
    title: "사이트 지도(sitemap.xml) 만들기",
    why: "사이트 지도는 검색 로봇에게 페이지 목록을 알려 주는 파일입니다. 없으면 일부 페이지를 놓칠 수 있습니다.",
    how: "웹 업체에 sitemap.xml 을 만들어 달라고 요청하세요.",
    forVendor: V,
  },
  sitemap_valid_xml: {
    title: "사이트 지도 파일의 형식 오류 고치기",
    why: "형식이 틀리면 검색 로봇이 페이지 목록을 읽지 못할 수 있습니다.",
    how: "웹 업체에 sitemap.xml 의 형식 오류를 고쳐 달라고 요청하세요.",
    forVendor: V,
  },
  sitemap_index_resolves: {
    title: "사이트 지도 묶음의 하위 파일 연결 고치기",
    why: "하위 사이트 지도가 열리지 않으면 그 안의 페이지 목록을 로봇이 읽지 못할 수 있습니다.",
    how: "웹 업체에 사이트 지도 묶음에 연결된 하위 파일이 모두 열리는지 확인해 달라고 요청하세요.",
    forVendor: V,
  },
  response_status: {
    title: "열리지 않는 페이지 고치기",
    why: "페이지가 오류로 열리면 방문자도 검색과 AI 답변용 로봇도 내용을 읽을 수 없습니다.",
    how: "웹 업체에 아래 페이지가 정상으로 열리도록 확인과 수정을 요청하세요.",
    forVendor: V,
  },
  page_weight_html: {
    title: "페이지 용량 줄이기",
    why: "페이지가 지나치게 무거우면 느려지고 로봇이 끝까지 읽지 못할 수 있습니다.",
    how: "웹 업체에 불필요한 코드와 이미지 용량을 줄여 달라고 요청하세요.",
    forVendor: V,
  },
  title_present: {
    title: "페이지 제목 넣기",
    why: "페이지 제목은 검색 결과와 AI 답변이 페이지를 이해하는 가장 기본 단서입니다.",
    how: "홈페이지 관리자 화면에서 해당 페이지의 제목(페이지 이름)을 병원명과 진료 내용이 드러나게 적어 주세요. 관리자 화면에 칸이 없으면 웹 업체에 요청하세요.",
    forVendor: C,
  },
  meta_description_present: {
    title: "페이지 요약 문구(설명) 넣기",
    why: "페이지를 한두 문장으로 설명하는 문구입니다. 검색 결과에 보일 수 있고 페이지 내용을 파악하는 데 쓰일 수 있습니다.",
    how: "홈페이지 관리자 화면의 검색 설정 또는 SEO 칸에 페이지 내용을 담은 한두 문장을 적어 주세요. 사실만 적고 과장 표현은 피하세요.",
    forVendor: C,
  },
  canonical_present: {
    title: "대표 주소(canonical) 지정하기",
    why: "같은 내용이 여러 주소로 열릴 때 대표 주소를 알려 주는 표시입니다. 없으면 페이지가 여러 개로 나뉘어 보일 수 있습니다.",
    how: "웹 업체에 각 페이지에 대표 주소 표시를 넣어 달라고 요청하세요.",
    forVendor: V,
  },
  h1_count: {
    title: "페이지의 큰 제목을 하나로 정리하기",
    why: "페이지마다 큰 제목이 하나 있으면 무엇에 대한 페이지인지 파악하기 쉽습니다.",
    how: "웹 업체에 페이지마다 큰 제목(H1)이 하나만 있도록 템플릿을 정리해 달라고 요청하세요.",
    forVendor: V,
  },
  og_tags: {
    title: "공유 미리보기 정보(Open Graph) 넣기",
    why: "카카오톡이나 SNS 에 주소를 공유할 때 보이는 제목과 이미지를 정하는 정보입니다.",
    how: "웹 업체에 공유 미리보기용 제목과 대표 이미지 설정을 요청하세요.",
    forVendor: V,
  },
  twitter_card: {
    title: "SNS 공유 카드 정보 넣기",
    why: "일부 SNS 에서 주소를 공유할 때 보이는 카드 정보입니다. 우선순위는 낮습니다.",
    how: "여유가 있을 때 웹 업체에 공유 카드 정보를 추가해 달라고 요청하세요.",
    forVendor: V,
  },
  jsonld_present: {
    title: "병원 정보를 담은 구조화 데이터 넣기",
    why: "병원 이름, 위치, 진료 시간 같은 기본 정보를 기계가 읽기 쉬운 형식으로 적어 두는 것입니다. 모든 AI 가 활용하는 것은 아니지만 정보를 정확히 전달하는 데 도움이 될 수 있습니다.",
    how: "웹 업체에 병원 유형(의원, 병원, 한의원 등)에 맞는 구조화 데이터를 홈페이지에 넣어 달라고 요청하세요. 병원 이름·종류·위치·진료시간 같은 기본 정보만 넣고 그 밖의 내용은 넣지 않습니다.",
    forVendor: V,
  },
  jsonld_valid: {
    title: "구조화 데이터의 문법 오류 고치기",
    why: "형식이 틀리면 기계가 병원 정보를 읽지 못합니다.",
    how: "웹 업체에 홈페이지의 구조화 데이터 오류를 고쳐 달라고 요청하세요.",
    forVendor: V,
  },
  jsonld_types: {
    title: "병원 유형에 맞는 구조화 데이터 넣기",
    why: "병원의 종류를 정확히 적어 두면 기계가 병원을 이해하기 쉬워질 수 있습니다.",
    how: "웹 업체에 병원 유형에 맞는 구조화 데이터를 추가해 달라고 요청하세요. 병원 이름·종류·위치·진료시간 같은 기본 정보만 넣고 그 밖의 내용은 넣지 않습니다.",
    forVendor: V,
  },
  jsonld_org_identity: {
    title: "병원 식별 정보를 사이트 전체에서 하나로 통일하기",
    why: "페이지마다 병원 정보가 다르게 적혀 있으면 같은 병원이 여러 곳으로 보일 수 있습니다.",
    how: "웹 업체에 구조화 데이터의 병원 식별 값을 사이트 전체에서 하나로 맞춰 달라고 요청하세요.",
    forVendor: V,
  },
  hreflang_present: {
    title: "다국어 페이지의 언어 표시 정리하기",
    why: "여러 언어 페이지가 있을 때 어느 언어 페이지인지 알려 주는 표시입니다.",
    how: "웹 업체에 다국어 페이지의 기본 언어(x-default) 표시를 추가해 달라고 요청하세요.",
    forVendor: V,
  },
  viewport_meta: {
    title: "모바일 화면 맞춤 설정 넣기",
    why: "휴대폰에서 페이지가 제대로 보이게 하는 기본 설정입니다.",
    how: "웹 업체에 모바일 화면 맞춤 설정을 확인해 달라고 요청하세요.",
    forVendor: V,
  },
  charset_declared: {
    title: "글자 인코딩 선언하기",
    why: "한글이 깨져 보이는 일을 막는 기본 설정입니다.",
    how: "웹 업체에 글자 인코딩(UTF-8) 선언을 추가해 달라고 요청하세요.",
    forVendor: V,
  },
  html_lang: {
    title: "페이지 언어(한국어) 표시하기",
    why: "페이지가 어떤 언어인지 알려 주는 표시입니다.",
    how: "웹 업체에 페이지 언어 표시를 한국어로 지정해 달라고 요청하세요.",
    forVendor: V,
  },
  images_alt_coverage: {
    title: "이미지에 설명 글(대체 텍스트) 달기",
    why: "이미지에 설명 글이 있으면 시각장애 방문자와 기계가 이미지 내용을 파악하는 데 도움이 됩니다.",
    how: "홈페이지 관리자 화면에서 이미지마다 무엇을 찍은 사진인지 짧게 적어 주세요. 시술 결과를 내세우는 표현은 쓰지 않습니다.",
    forVendor: C,
  },
  mixed_content: {
    title: "안전하지 않은 주소로 불러오는 이미지·파일 고치기",
    why: "안전한 페이지 안에 안전하지 않은 파일이 섞이면 브라우저 경고가 뜨거나 일부가 보이지 않을 수 있습니다.",
    how: "웹 업체에 http 로 불러오는 이미지와 파일을 https 로 바꿔 달라고 요청하세요.",
    forVendor: V,
  },
  noindex_meta: {
    title: "검색에서 제외하는 표시(noindex) 풀기",
    why: "이 표시가 있으면 검색 서비스가 해당 페이지를 목록에 올리지 않습니다.",
    how: "의도한 것이 아니라면 웹 업체에 아래 페이지의 검색 제외 표시를 풀어 달라고 요청하세요.",
    forVendor: V,
  },
  soft_404: {
    title: "없는 페이지가 정상 페이지처럼 응답하는 문제 고치기",
    why: "없는 주소인데 정상으로 응답하면 로봇이 빈 페이지를 병원 페이지로 오해할 수 있습니다.",
    how: "웹 업체에 없는 주소는 오류 페이지(404)로 응답하도록 설정해 달라고 요청하세요.",
    forVendor: V,
  },
  visible_text_volume: {
    title: "스크립트 없이도 글이 보이게 하기",
    why: "글이 스크립트로만 그려지면 일부 로봇은 내용을 읽지 못할 수 있습니다. 로봇마다 다르며 확인되지 않은 부분이 있습니다.",
    how: "웹 업체에 페이지의 핵심 글(진료 안내, 위치, 시간)이 처음 불러올 때부터 들어 있도록 개선할 수 있는지 문의하세요.",
    forVendor: V,
  },
  sitemap_detail_coverage: {
    title: "사이트 지도에 상세 페이지 빠짐없이 넣기",
    why: "사이트 지도에 없는 페이지는 로봇이 늦게 발견하거나 놓칠 수 있습니다.",
    how: "웹 업체에 진료 안내 등 상세 페이지가 사이트 지도에 모두 들어가도록 요청하세요.",
    forVendor: V,
  },
  sitemap_size_limit: {
    title: "사이트 지도 크기 나누기",
    why: "사이트 지도가 너무 크면 일부를 읽지 못할 수 있습니다.",
    how: "웹 업체에 사이트 지도를 여러 파일로 나누어 달라고 요청하세요.",
    forVendor: V,
  },
};

const TECH_VENDOR_HOW: Record<string, string> = {
  https_enabled: "유효한 SSL 인증서를 설치하고 모든 페이지가 https 로 200 응답하도록 구성하세요.",
  http_to_https_redirect: "http 요청을 https 같은 경로로 301 리다이렉트하세요.",
  robots_present: "사이트 루트에 robots.txt 를 제공하세요(허용 규칙과 sitemap 위치 포함).",
  robots_blocks_all: "robots.txt 의 전체 차단(Disallow: /) 규칙을 제거하세요.",
  robots_lists_sitemap: "robots.txt 에 Sitemap: 줄로 sitemap.xml 주소를 추가하세요.",
  ai_search_crawler_access: "robots.txt 에서 AI 검색 크롤러(예: OAI-SearchBot, PerplexityBot, ClaudeBot) 차단 규칙을 점검하고, 의도하지 않은 차단은 해제하세요.",
  ai_crawler_purpose_policy: "학습용 크롤러와 검색 답변용 크롤러를 구분해 robots.txt 규칙을 정리하세요. 허용 범위는 병원과 확인한 뒤 반영하세요.",
  llms_txt_present: "사이트 루트에 llms.txt 를 추가할 수 있는지 검토하세요(우선순위 낮음).",
  favicon_present: "병원 로고 기반 favicon 을 설정하세요.",
  sitemap_present: "유효한 sitemap.xml 을 생성해 사이트 루트에 제공하세요.",
  sitemap_valid_xml: "sitemap.xml 의 XML 형식 오류를 수정하세요.",
  sitemap_index_resolves: "sitemap index 가 가리키는 하위 sitemap 이 모두 200 으로 열리도록 수정하세요.",
  response_status: "아래 페이지가 200 으로 응답하도록 오류 원인을 수정하거나 올바른 주소로 연결하세요.",
  page_weight_html: "HTML 용량을 줄이세요(불필요한 인라인 코드와 중복 마크업 제거).",
  canonical_present: "각 페이지 head 에 자기 자신을 가리키는 canonical 링크를 추가하세요.",
  h1_count: "템플릿에서 페이지당 h1 이 하나만 출력되도록 수정하세요.",
  og_tags: "페이지 head 에 og:title, og:description, og:image 를 추가하세요.",
  twitter_card: "페이지 head 에 twitter:card 메타를 추가하세요(우선순위 낮음).",
  jsonld_present: "병원 유형(MedicalClinic, Hospital 등 실제 유형)에 맞는 JSON-LD 를 추가하세요. 이름, 주소, 전화, 진료시간 같은 기본 사실만 넣고 평점, 리뷰, 시술 결과 관련 속성은 넣지 마세요.",
  jsonld_valid: "JSON-LD 구문 오류를 수정하고 유효성 검사를 통과시키세요.",
  jsonld_types: "병원 유형(MedicalClinic, Hospital 등 실제 유형)에 맞는 JSON-LD 타입을 추가하세요. 평점, 리뷰, 시술 결과 관련 속성은 넣지 마세요.",
  jsonld_org_identity: "병원 엔터티의 @id 를 사이트 전체에서 하나의 값으로 통일하세요.",
  hreflang_present: "다국어 페이지에 x-default hreflang 을 추가하세요.",
  viewport_meta: "head 에 viewport 메타를 추가하세요.",
  charset_declared: "UTF-8 charset 을 선언하세요.",
  html_lang: "html lang 속성을 ko 로 지정하세요.",
  mixed_content: "https 페이지에서 http 로 불러오는 리소스를 https 로 바꾸세요.",
  noindex_meta: "아래 페이지의 noindex 지시(메타 또는 응답 헤더)를 제거하세요. 의도한 설정이면 병원에 확인하세요.",
  soft_404: "존재하지 않는 주소가 404 상태 코드로 응답하도록 설정하세요.",
  visible_text_volume: "핵심 본문(진료 안내, 위치, 시간)이 JavaScript 실행 없이 초기 HTML 에 들어가도록 서버 렌더링 또는 정적 출력으로 개선하세요.",
  sitemap_detail_coverage: "상세 페이지가 sitemap 에 모두 포함되도록 생성 규칙을 수정하세요.",
  sitemap_size_limit: "sitemap 을 50,000 URL / 50MB 한도 안에서 여러 파일로 나누고 index 로 묶으세요.",
};
for (const [id, how] of Object.entries(TECH_VENDOR_HOW)) TECH_FIX_COPY[id].vendorHow = how;

export const SECURITY_GROUP_COPY: FixCopy = {
  title: "사이트 보안 설정 보강",
  why: "방문자 정보를 보호하는 기본 설정입니다. AI 답변 노출과 직접 연결된다고 확인된 것은 아니어서 우선순위는 낮습니다.",
  how: "웹 업체에 아래 보안 설정을 점검하고 보강해 달라고 요청하세요.",
  vendorHow: "아래 항목의 응답 헤더를 점검해 설정하세요. HSTS, CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy 를 확인하고, 서버 버전 헤더는 제거하고, 쿠키에는 Secure, HttpOnly, SameSite 를 지정하세요.",
  forVendor: V,
};

export const SECURITY_LABELS: Record<string, string> = {
  hsts: "접속 보안 강제(HSTS)",
  csp: "콘텐츠 보안 정책",
  x_frame_options: "화면 삽입 차단",
  x_content_type_options: "파일 유형 고정",
  referrer_policy: "이전 주소 전달 제한",
  permissions_policy: "기능 사용 권한 제한",
  server_header_leak: "서버 버전 정보 노출",
  cookie_flags: "쿠키 보안 속성",
};

export const GENERIC_TECH_COPY: FixCopy = {
  title: "홈페이지 점검 항목 확인",
  why: "점검에서 개선할 부분이 발견되었습니다. 자세한 내용은 웹 업체와 함께 확인해 보세요.",
  how: "웹 업체에 이 점검 항목의 내용을 전달하고 확인을 요청하세요.",
  vendorHow: "이 점검 항목의 원인을 확인하고 필요한 조치를 알려 주세요.",
  forVendor: V,
};

/** 블로그·글 쪽 항목. 병원 직원이 블로그 관리자 화면이나 CMS 에서 직접 할 수 있다. */
export const BLOG_FIX_COPY: Record<string, FixCopy> = {
  post_fetch_success_rate: {
    title: "일부 블로그 글이 열리지 않는 문제 확인하기",
    why: "열리지 않는 글은 검색과 AI 답변이 참고할 수 없습니다.",
    how: "블로그 관리자 화면에서 비공개나 삭제된 글이 없는지 확인하고, 공개해야 할 글은 공개로 바꿔 주세요.",
    forVendor: C,
  },
  "frequency.posts_per_week": {
    title: "글을 꾸준히 올리기",
    why: "글이 꾸준히 올라오면 새 정보가 반영되는 곳으로 보일 수 있습니다. 노출이 늘어난다고 단정할 수는 없습니다.",
    how: "주 1회 정도의 발행 일정을 정해 두세요. 이 서비스가 만든 월간 글을 게시하는 것도 방법입니다.",
    forVendor: C,
  },
  "frequency.last_post_age_days": {
    title: "최근 글 올리기",
    why: "마지막 글이 오래되면 정보가 낡았다고 보일 수 있습니다.",
    how: "최근 진료 안내나 공지를 담은 글을 하나 올려 주세요.",
    forVendor: C,
  },
  "length.avg_chars": {
    title: "글의 분량을 조금 늘리기",
    why: "내용이 짧으면 질문에 답할 재료가 부족할 수 있습니다.",
    how: "환자가 자주 묻는 내용을 순서대로 설명하는 부분을 더해 주세요. 사실에 근거한 설명만 적습니다.",
    forVendor: C,
  },
  "keyword.brand": {
    title: "병원 이름이 글에 충분히 나오게 하기",
    why: "글 안에 병원 이름이 거의 없으면 AI 가 그 글을 병원과 연결하기 어려울 수 있습니다.",
    how: "아래 이름이 자연스럽게 나오도록 글의 소개 문장과 마무리를 고쳐 주세요.",
    forVendor: C,
  },
  "keyword.category": {
    title: "진료 주제가 글에 충분히 다뤄지게 하기",
    why: "환자가 찾는 진료 주제를 다룬 글이 적으면 그 질문에서 병원이 언급되기 어려울 수 있습니다.",
    how: "아래 주제를 다루는 글을 쓰거나 기존 글에 해당 설명을 더해 주세요.",
    forVendor: C,
  },
  duplicates: {
    title: "내용이 겹치는 글 정리하기",
    why: "같은 내용의 글이 여러 개면 어느 글을 참고할지 흐려질 수 있습니다.",
    how: "겹치는 글은 하나로 합치거나 각각 다른 관점으로 고쳐 주세요.",
    forVendor: C,
  },
  h1_pattern: {
    title: "글마다 큰 제목을 하나로 정리하기",
    why: "큰 제목이 하나 있으면 글의 주제를 파악하기 쉽습니다.",
    how: "글 제목은 하나만 두고, 본문 안의 소제목은 작은 제목 서식으로 바꿔 주세요.",
    forVendor: C,
  },
  "content_depth.below_min_h2_pct": {
    title: "긴 글을 소제목으로 나누기",
    why: "소제목으로 나뉜 글은 필요한 부분만 골라 참고하기 쉽습니다.",
    how: "글을 3개 이상의 소제목으로 나누어 주세요.",
    forVendor: C,
  },
  meta_description_coverage: {
    title: "글마다 요약 문구 넣기",
    why: "글을 한두 문장으로 설명하는 문구가 있으면 내용을 파악하기 쉽습니다.",
    how: "글을 올릴 때 요약(설명) 칸에 한두 문장을 적어 주세요. 칸이 없는 블로그는 글 첫 문단을 요약처럼 쓰세요.",
    forVendor: C,
  },
  internal_link_orphan_rate: {
    title: "관련 글끼리 서로 연결하기",
    why: "다른 글에서 연결되지 않은 글은 발견되기 어려울 수 있습니다.",
    how: "관련 있는 글의 본문에 서로의 주소를 연결해 주세요.",
    forVendor: C,
  },
  sample_size: {
    title: "표본이 적음",
    why: "",
    how: "",
    forVendor: C,
    skip: true,
  },
  posts_crawled: {
    title: "수집된 글 없음",
    why: "",
    how: "",
    forVendor: C,
    skip: true,
  },
};

export const GENERIC_BLOG_COPY: FixCopy = {
  title: "블로그 점검 항목 확인",
  why: "블로그 점검에서 개선할 부분이 발견되었습니다.",
  how: "블로그 관리자 화면에서 해당 부분을 확인해 보세요.",
  forVendor: C,
};

/** 블로그 지표 id → 문구 표 키. 키워드 지표는 단어를 떼고 종류만 남긴다(키 안정). */
export function blogCopyKey(metric: string): string {
  const m = /^keyword\.(brand|category)\./.exec(metric);
  return m ? `keyword.${m[1]}` : metric;
}

/** 키워드 지표의 단어(예시로 보여 줄 값). */
export function blogMetricTerm(metric: string): string | null {
  const m = /^keyword\.(?:brand|category)\.(.+)$/.exec(metric);
  return m ? m[1] : null;
}

export const CLINIC_FIX_COPY = {
  facts: {
    title: "병원 소개 페이지의 기본 정보 정비",
    why: "진료과목, 위치, 진료시간, 의료진 같은 기본 정보가 소개 페이지에 정확하고 한곳에 모여 있으면 AI 가 병원을 설명할 때 참고하기 쉬워질 수 있습니다.",
    how: "소개 페이지에 진료과목, 주소와 찾아오는 길, 진료시간, 의료진 이름과 전문 분야를 최신 내용으로 적어 주세요. 다른 곳(지도, 블로그)과 같은 내용인지도 확인하세요.",
    forVendor: C,
  },
  structured: {
    title: "병원 유형 구조화 데이터 넣기",
    why: "병원 이름, 종류, 위치, 진료 시간을 기계가 읽기 쉬운 형식으로 적어 두는 것입니다. 모든 AI 가 활용하는 것은 아니며 도움이 되는 정도는 확인되지 않았습니다.",
    how: "웹 업체에 병원 유형(의원, 병원, 한의원 등)에 맞는 구조화 데이터를 홈페이지에 넣어 달라고 요청하세요. 병원 이름·종류·위치·진료시간 같은 기본 정보만 넣고 그 밖의 내용은 넣지 않습니다.",
    vendorHow: TECH_VENDOR_HOW.jsonld_present,
    forVendor: V,
  },
  links: {
    title: "글과 병원 소개 페이지 연결하기",
    why: "블로그나 칼럼 글에서 병원 소개 페이지로 연결하면 글을 읽은 사람과 기계가 어떤 병원이 쓴 글인지 알기 쉬워질 수 있습니다.",
    how: "글 마지막에 병원 소개 페이지 주소를 넣고, 소개 페이지에서도 최근 글로 이어지는 링크를 두세요.",
    forVendor: C,
  },
} as const;

// ── 지도 정보 점검(map:<platform>:<topic>) ───────────────────────────
// 병원이 직접 고치는 일이다(웹 업체 요청서에 넣지 않는다). 플랫폼 메뉴 경로는 지어내지 않고 고치는 곳 이름만 적는다.

export type MapCopyPlatform = "naver" | "kakao" | "google";
export type MapCopyTopic = "name" | "address" | "phone" | "missing" | "ambiguous";

export const MAP_PLATFORM_LABELS: Record<MapCopyPlatform, string> = { naver: "네이버", kakao: "카카오", google: "구글" };
/** 플랫폼별로 병원이 정보를 고치는 곳 */
export const MAP_EDIT_PLACES: Record<MapCopyPlatform, string> = {
  naver: "네이버 스마트플레이스",
  kakao: "카카오맵 매장관리",
  google: "구글 비즈니스 프로필",
};
const MAP_FIELD_LABELS = { name: "상호", address: "주소", phone: "전화번호" } as const;
const MAP_FIELD_WHY = {
  name: "환자가 지도에서 병원 이름으로 찾습니다. 지도에 올라간 상호가 병원 정보와 다르면 찾기 어렵거나 다른 곳으로 오해할 수 있습니다.",
  address: "환자가 지도에서 길 찾기를 합니다. 지도에 올라간 주소가 병원 정보와 다르면 다른 곳으로 안내될 수 있습니다.",
  phone: "환자가 지도에서 바로 전화를 겁니다. 지도에 올라간 번호가 병원 정보와 다르면 연락이 닿지 않을 수 있습니다.",
} as const;

/** 지도 항목 문구. verified=false 면 '확인 필요' 제목(값을 그대로 비교하지 못한 경우). */
export function mapFixCopy(platform: MapCopyPlatform, topic: MapCopyTopic, verified = true): FixCopy {
  const label = MAP_PLATFORM_LABELS[platform];
  const place = MAP_EDIT_PLACES[platform];
  if (topic === "missing") {
    return {
      title: `${label} 지도에서 병원을 찾지 못했습니다`,
      why: "이번 점검에서 병원 이름과 지역으로 검색했지만 병원으로 보이는 곳을 찾지 못했습니다. 등록되어 있지 않거나, 이름·주소가 달라 찾지 못했을 수 있습니다. 환자는 지도에서 병원을 찾아 전화하거나 길을 찾습니다.",
      how: `${place}에서 병원이 등록되어 있는지 확인하고, 없으면 병원 정보를 등록합니다.`,
      forVendor: false,
    };
  }
  if (topic === "ambiguous") {
    return {
      title: `${label} 지도에 병원으로 보이는 곳이 여러 개입니다`,
      why: "같은 지역에 병원 이름과 맞는 장소가 여러 개 있어 어느 곳이 병원인지 가리지 못했습니다. 예전 정보나 중복된 장소가 있으면 환자가 다른 곳을 볼 수 있습니다.",
      how: `${place}에서 병원 정보를 확인하고, 아래 장소 중 병원이 아닌 곳이 병원으로 보이지 않는지 살펴봅니다.`,
      forVendor: false,
    };
  }
  const field = MAP_FIELD_LABELS[topic];
  return {
    title: verified ? `${label} 지도의 ${field}가 병원 정보와 다릅니다` : `${label} 지도의 ${field}를 확인해 주세요`,
    why: MAP_FIELD_WHY[topic],
    how: `${place}에서 병원 정보를 수정합니다.`,
    forVendor: false,
  };
}

/** 시험용: 고정 문구 전체(의료광고 규칙 점검 대상). */
export function allFixCopyStrings(): string[] {
  const out: string[] = [];
  const push = (c: FixCopy) => {
    if (c.skip) return;
    for (const s of [c.title, c.why, c.how, c.vendorHow]) if (s) out.push(s);
  };
  for (const c of Object.values(TECH_FIX_COPY)) if (!c.group) push(c);
  push(SECURITY_GROUP_COPY);
  out.push(...Object.values(SECURITY_LABELS));
  push(GENERIC_TECH_COPY);
  for (const c of Object.values(BLOG_FIX_COPY)) push(c);
  push(GENERIC_BLOG_COPY);
  for (const c of Object.values(CLINIC_FIX_COPY)) push(c);
  for (const platform of Object.keys(MAP_PLATFORM_LABELS) as MapCopyPlatform[]) {
    for (const topic of ["name", "address", "phone", "missing", "ambiguous"] as MapCopyTopic[]) {
      push(mapFixCopy(platform, topic, true));
      push(mapFixCopy(platform, topic, false));
    }
  }
  out.push(UNVERIFIED_LABEL);
  return out;
}
