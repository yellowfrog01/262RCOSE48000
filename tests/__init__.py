"""시험 패키지: `python -m unittest tests.<module>` 단독 실행에서도 config 대체를 설치한다."""
from common import config_fallback

config_fallback.install()
