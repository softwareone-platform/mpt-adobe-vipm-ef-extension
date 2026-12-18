import contextlib
import importlib
import logging
import re

import pytest
from mpt_api_client import MPTClient
from mpt_api_client.resources.catalog.items import Item, ItemsService

migration_module = importlib.import_module("migrations.20261218120000_renewal_no_line_change_item")

PRODUCT_ID = "PRD-1111-1111"


@pytest.fixture
def renamed_item():
    return {
        "name": migration_module.ITEM_NAME,
        "description": migration_module.ITEM_DESCRIPTION,
    }


@pytest.fixture
def items_service(mocker):
    service = mocker.create_autospec(ItemsService, instance=True)
    service.filter.return_value = service
    service.iterate.return_value = []
    return service


@pytest.fixture
def migration(mocker, monkeypatch, items_service):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", f" {PRODUCT_ID} ,")
    mpt_client = mocker.create_autospec(MPTClient, instance=True)
    mpt_client.catalog.items = items_service
    instance = migration_module.Migration()
    instance.mpt_client = mpt_client
    return instance


@pytest.fixture
def item_factory():
    def factory(name, description, external_ids, item_id="ITM-1111-1111-0001"):
        return Item({
            "id": item_id,
            "name": name,
            "description": description,
            "externalIds": external_ids,
        })

    return factory


@pytest.fixture
def marker_item(item_factory):
    return item_factory(
        "Early Renewal (No Changes)", "", {"vendor": "adobe-early-renewal-no-change"}
    )


def test_run_fails_without_configured_products(migration, monkeypatch):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", " , ")

    with pytest.raises(
        migration_module.MarkerItemError, match=re.escape("MPT_PRODUCTS_IDS is empty.")
    ):
        migration.run()


def test_run_looks_up_marker_by_old_and_new_external_id(migration, items_service, marker_item):
    items_service.iterate.return_value = [marker_item]

    migration.run()  # act

    assert str(items_service.filter.call_args.args[0]) == (
        f"and(eq(product.id,'{PRODUCT_ID}'),in(externalIds.vendor,"
        "('adobe-early-renewal-no-change','adobe-renewal-no-line-change')))"
    )


@pytest.mark.parametrize(
    "external_ids",
    [
        {"vendor": "adobe-early-renewal-no-change", "operations": "OPS-1"},
        {"vendor": "adobe-renewal-no-line-change", "operations": "OPS-1"},
    ],
)
def test_run_renames_marker_item(
    migration, items_service, item_factory, renamed_item, external_ids
):
    items_service.iterate.return_value = [
        item_factory("Early Renewal (No Changes)", "Early renewal only.", external_ids)
    ]

    migration.run()  # act

    items_service.update.assert_called_once_with(
        "ITM-1111-1111-0001",
        {
            **renamed_item,
            "externalIds": {"vendor": "adobe-renewal-no-line-change", "operations": "OPS-1"},
        },
    )


def test_run_renames_marker_item_without_external_ids(
    migration, items_service, item_factory, renamed_item
):
    items_service.iterate.return_value = [item_factory("Early Renewal (No Changes)", "", None)]

    migration.run()  # act

    items_service.update.assert_called_once_with(
        "ITM-1111-1111-0001",
        {**renamed_item, "externalIds": {"vendor": "adobe-renewal-no-line-change"}},
    )


def test_run_leaves_renamed_marker_item_unchanged(
    migration, items_service, item_factory, renamed_item
):
    items_service.iterate.return_value = [
        item_factory(
            renamed_item["name"],
            renamed_item["description"],
            {"vendor": "adobe-renewal-no-line-change"},
        )
    ]

    migration.run()  # act

    items_service.update.assert_not_called()


def test_run_fails_when_marker_item_is_missing(migration):
    with pytest.raises(migration_module.MarkerItemError) as error_info:
        migration.run()

    assert str(error_info.value) == (
        f"Renewal marker item not renamed:\n- Product {PRODUCT_ID}: renewal marker item not found."
    )


@pytest.fixture
def duplicate_marker_items(item_factory, marker_item):
    return [
        marker_item,
        item_factory(
            "Renewal (No Line Changes)",
            "",
            {"vendor": "adobe-renewal-no-line-change"},
            item_id="ITM-1111-1111-0002",
        ),
    ]


def test_run_fails_on_several_marker_items(migration, items_service, duplicate_marker_items):
    items_service.iterate.return_value = duplicate_marker_items

    with pytest.raises(migration_module.MarkerItemError) as error_info:
        migration.run()

    assert str(error_info.value) == (
        f"Renewal marker item not renamed:\n- Product {PRODUCT_ID}: 2 renewal marker items "
        "found (ITM-1111-1111-0001, ITM-1111-1111-0002)."
    )


def test_run_lists_the_error_of_every_failed_product(
    migration, monkeypatch, items_service, marker_item, duplicate_marker_items
):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", f"{PRODUCT_ID},PRD-2222-2222,PRD-3333-3333")
    items_service.iterate.side_effect = [[], [marker_item], duplicate_marker_items]

    with pytest.raises(migration_module.MarkerItemError) as error_info:
        migration.run()

    assert str(error_info.value) == (
        "Renewal marker item not renamed:\n"
        f"- Product {PRODUCT_ID}: renewal marker item not found.\n"
        "- Product PRD-3333-3333: 2 renewal marker items found "
        "(ITM-1111-1111-0001, ITM-1111-1111-0002)."
    )


def test_run_renames_the_other_products_before_failing(
    migration, monkeypatch, items_service, marker_item
):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", f"{PRODUCT_ID},PRD-2222-2222")
    items_service.iterate.side_effect = [[], [marker_item]]

    with pytest.raises(migration_module.MarkerItemError):
        migration.run()

    items_service.update.assert_called_once()
    assert items_service.update.call_args.args[0] == "ITM-1111-1111-0001"


def test_run_logs_an_empty_product_list(migration, monkeypatch, caplog):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", " , ")

    with caplog.at_level(logging.ERROR), pytest.raises(migration_module.MarkerItemError):
        migration.run()  # act

    assert caplog.messages == ["MPT_PRODUCTS_IDS is empty."]


def test_run_logs_each_failed_product(
    migration, monkeypatch, items_service, duplicate_marker_items, caplog
):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", f"{PRODUCT_ID},PRD-2222-2222,PRD-3333-3333")
    items_service.iterate.side_effect = [[], duplicate_marker_items[:1], duplicate_marker_items]

    with caplog.at_level(logging.ERROR), pytest.raises(migration_module.MarkerItemError):
        migration.run()  # act

    assert caplog.messages == [
        f"Product {PRODUCT_ID}: renewal marker item not found.",
        (
            "Product PRD-3333-3333: 2 renewal marker items found "
            "(ITM-1111-1111-0001, ITM-1111-1111-0002)."
        ),
    ]


class MarkerItemCatalog:
    def __init__(self, mocker):
        self.mocker = mocker
        self.items_by_product = {}

    def filter_by_product(self, query):
        product_id = re.search(r"eq\(product\.id,'([^']+)'\)", str(query)).group(1)
        product_items = self.mocker.create_autospec(ItemsService, instance=True)
        product_items.iterate.return_value = [
            Item(item_data) for item_data in self.items_by_product[product_id]
        ]
        return product_items

    def update_item(self, item_id, changes):
        for product_marker_items in self.items_by_product.values():
            for item_data in product_marker_items:
                if item_data["id"] == item_id:
                    item_data.update(changes)


@pytest.fixture
def catalog(mocker, items_service):
    marker_catalog = MarkerItemCatalog(mocker)
    items_service.filter.side_effect = marker_catalog.filter_by_product
    items_service.update.side_effect = marker_catalog.update_item
    return marker_catalog.items_by_product


def test_rerun_after_a_failure_renames_only_the_failed_product(
    migration, monkeypatch, items_service, catalog
):
    monkeypatch.setenv("MPT_PRODUCTS_IDS", f"{PRODUCT_ID},PRD-2222-2222")
    catalog[PRODUCT_ID] = []
    catalog["PRD-2222-2222"] = [
        {
            "id": "ITM-2222-2222-0001",
            "name": "Early Renewal (No Changes)",
            "description": "",
            "externalIds": {"vendor": "adobe-early-renewal-no-change"},
        }
    ]
    with contextlib.suppress(migration_module.MarkerItemError):
        migration.run()
    catalog[PRODUCT_ID] = [
        {
            "id": "ITM-1111-1111-0001",
            "name": "Early Renewal (No Changes)",
            "description": "",
            "externalIds": {"vendor": "adobe-early-renewal-no-change"},
        }
    ]
    items_service.update.reset_mock()

    migration.run()  # act

    assert [call.args[0] for call in items_service.update.call_args_list] == ["ITM-1111-1111-0001"]
