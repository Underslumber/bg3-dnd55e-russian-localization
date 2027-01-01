import importlib.util
import json
from pathlib import Path

import pytest


SCRIPT_PATH = Path(__file__).resolve().parents[1] / "fill-translation-openrouter.py"
SPEC = importlib.util.spec_from_file_location("fill_translation_openrouter", SCRIPT_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


def preserves_term(term: str, translated_text: str) -> bool:
    fragments = MODULE.extract_russian_term_fragments(term)
    normalized = MODULE.normalize_russian_for_glossary_match(translated_text)
    return bool(fragments) and all(fragment in normalized for fragment in fragments)


def test_short_adjective_is_cut_before_its_ending():
    assert MODULE.extract_russian_term_fragments("Дикий облик") == ["дик", "обли"]


def test_oblique_cases_of_short_adjective_are_accepted():
    for text in (
        "Дикий облик",
        "Находясь в Диком облике, вы получаете следующие преимущества.",
        "Каждая из ваших атак в форме Дикого облика наносит урон Излучением.",
        "Вы управляете Диким обликом.",
    ):
        assert preserves_term("Дикий облик", text), text


def test_unrelated_translation_is_still_rejected():
    assert not preserves_term("Дикий облик", "Вы принимаете звериную форму.")


def test_longer_words_keep_the_previous_fragment_cut():
    assert MODULE.extract_russian_term_fragments("Спасбросок от смерти") == ["спасброс", "смер"]
    assert MODULE.extract_russian_term_fragments("Невидимость") == ["невидим"]


def test_documented_spell_slot_noun_forms_are_accepted():
    for form in (
        "ячейка",
        "ячейки",
        "ячейке",
        "ячейку",
        "ячейкой",
        "ячейкою",
        "ячеек",
        "ячейкам",
        "ячейками",
        "ячейках",
    ):
        assert preserves_term("Ячейки заклинаний", f"{form} заклинаний"), form


def test_assert_translation_quality_accepts_inflected_glossary_term():
    MODULE.assert_translation_quality(
        "h334bd2c8g7709g2b93g78b1g773fe3b8ebf1",
        "Each of your attacks in a Wild Shape form can deal its normal damage type or Radiant damage.",
        "Каждая из ваших атак в форме Дикого облика может наносить свой обычный тип урона или урон Излучением.",
        {"Wild Shape": "Дикий облик"},
    )


def test_specific_spell_slot_heading_overrides_nested_glossary_term():
    selected = MODULE.select_relevant_glossary(
        {
            "Spell Slots": "Ячейки заклинаний",
            "Recovering Spell Slots": "Восстановление ячеек заклинаний",
        },
        ["Recovering Spell Slots"],
    )

    assert selected == {
        "Recovering Spell Slots": "Восстановление ячеек заклинаний",
    }
    MODULE.assert_translation_quality(
        "hc923040bgca3dgc5c9g86f9g4961f50ef2b1",
        "Recovering Spell Slots",
        "Восстановление ячеек заклинаний",
        selected,
    )


def test_general_spell_slots_mapping_accepts_genitive_plural_in_headings():
    glossary = {"Spell Slots": "Ячейки заклинаний"}
    MODULE.assert_translation_quality(
        "hf7dfcf7fg4e1ag688fg2a49g07e3bc897b31",
        "Recovering Spell Slots",
        "Восстановление ячеек заклинаний",
        glossary,
    )
    MODULE.assert_translation_quality(
        "hc923040bgca3dgc5c9g86f9g4961f50ef2b1",
        "Converting Spell Slots to Focus Points",
        "Преобразование ячеек заклинаний в очки фокуса",
        glossary,
    )
    MODULE.assert_translation_quality(
        "h334bd2c8g7709g2b93g78b1g773fe3b8ebf1",
        "Recover a Spell Slot",
        "Восстановите одну ячейку заклинаний",
        glossary,
    )


@pytest.mark.parametrize(
    "translated_text",
    (
        "Восстановление слотов заклинаний",
        "Восстановление ячеек",
        "Восстановите одну ячейка заклинаний",
    ),
)
def test_general_spell_slots_mapping_rejects_missing_required_words(translated_text):
    with pytest.raises(ValueError):
        MODULE.assert_translation_quality(
            "h334bd2c8g7709g2b93g78b1g773fe3b8ebf1",
            "Recovering Spell Slots",
            translated_text,
            {"Spell Slots": "Ячейки заклинаний"},
        )


def test_source_credits_are_kept_out_of_model_output(monkeypatch):
    body = '<LSTag Tooltip="Damage">Damage</LSTag> [1]'
    ru = '<LSTag Tooltip="Damage">Урон</LSTag> [1]'
    batch = [
        {"contentuid": "a", "englishText": body + "<br><br>Source: Player's Handbook"},
        {"contentuid": "b", "englishText": body + "<br><br>Source: Player’s Handbook (2014)",
         "oldRussianText": ru + "<br><br>Источник: Книга игрока"},
    ]

    def respond(**kwargs):
        sent = json.loads(kwargs["messages"][1]["content"].split("Input:\n")[1])
        assert sent == [{"id": "a", "english": body}, {"id": "b", "english": body, "old_ru": ru}]
        result = [{"id": key, "ru": ru} for key in ("b", "a")]
        return {"choices": [{"message": {"content": json.dumps(result)}}]}

    monkeypatch.setattr(MODULE, "post_openrouter", respond)
    translations, _ = MODULE.translate_batch(batch, {}, {}, {}, "test", "", 1, {}, False)
    assert translations == {
        "a": ru + "<br><br>Источник: Книга игрока",
        "b": ru + "<br><br>Источник: Книга игрока (2014)",
    }


def test_unknown_source_and_untranslated_body_still_require_translation():
    unknown = "Damage<br><br>Source: Player's Unknown Book"
    assert MODULE.split_source_credit(unknown) == (unknown, "")
    with pytest.raises(ValueError, match="suspicious untranslated words"):
        MODULE.assert_translation_quality("a", "Damage", "Урон Player's", {})
    filled, _, pending = MODULE.prefill_jobs(
        [{"contentuid": "b", "englishText": "Source: Player's Handbook"}], {}, {}
    )
    assert filled == {"b": "Источник: Книга игрока"}
    assert not pending


def test_changed_versions_do_not_reuse_their_own_obsolete_translation(tmp_path):
    en = tmp_path / "english.xml"
    ru = tmp_path / "russian.xml"
    xml = '<contentList><content contentuid="a" version="{}">{}</content></contentList>'
    en.write_text(xml.format(2, "Three spells"), encoding="utf-8")
    ru.write_text(xml.format(1, "Два заклинания"), encoding="utf-8")
    entry = {"contentuid": "a", "englishText": "Three spells", "version": "2",
             "text": "Два заклинания", "oldRussianText": "Два заклинания"}
    edited = dict(entry, contentuid="b", text="Три заклинания")
    jobs, _ = MODULE.build_jobs({"updates": [entry, edited]}, False, {})
    memory = MODULE.build_exact_translation_memory(en, ru)
    _, _, pending = MODULE.prefill_jobs(jobs, memory, {})
    assert [job["contentuid"] for job in pending] == ["a"]
