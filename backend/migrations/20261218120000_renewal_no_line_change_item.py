import logging
import os
from typing import Any, override

from mpt_api_client import RQLQuery
from mpt_tool.migration import SchemaBaseMigration
from mpt_tool.migration.mixins import MPTAPIClientMixin

logger = logging.getLogger(__name__)

OLD_EXTERNAL_ID = "adobe-early-renewal-no-change"
NEW_EXTERNAL_ID = "adobe-renewal-no-line-change"
ITEM_NAME = "Renewal (No Line Changes)"
ITEM_DESCRIPTION = (
    "This item is used to process a renewal order that changes no item quantities: "
    "an early renewal of the current quantities, or an at-anniversary plan whose only "
    "change is a discount code."
)


class MarkerItemError(Exception):
    """The renewal marker item cannot be renamed on the configured products."""


class Migration(SchemaBaseMigration, MPTAPIClientMixin):
    """Rename the renewal marker item that carries a renewal order with no line changes.

    The marker was named "Early Renewal (No Changes)" with the vendor external
    id ``adobe-early-renewal-no-change``, but the renewal wizard also uses it
    for at-anniversary plans whose only change is a discount code. The item is
    found by the old or the new vendor external id, so rerunning the migration
    leaves an already renamed item unchanged. A product with no marker item or
    more than one does not stop the run: the other products are renamed, and
    the run then fails with the list of products it could not rename.
    """

    @override
    def run(self) -> None:
        """Rename the marker item on every configured product.

        Raises:
            MarkerItemError: When no product is configured, or after every product
                was processed, listing each product with no marker item or more than one.
        """
        raw_products = os.getenv("MPT_PRODUCTS_IDS", "")
        product_ids = [pid.strip() for pid in raw_products.split(",") if pid.strip()]
        if not product_ids:
            logger.error("MPT_PRODUCTS_IDS is empty.")
            raise MarkerItemError("MPT_PRODUCTS_IDS is empty.")

        product_errors = [self._rename_marker_item(product_id) for product_id in product_ids]
        errors = [error for error in product_errors if error]
        if errors:
            error_lines = "\n".join(f"- {error}" for error in errors)
            raise MarkerItemError(f"Renewal marker item not renamed:\n{error_lines}")

    def _rename_marker_item(self, product_id: str) -> str | None:
        marker_items = self._find_marker_items(product_id)
        if len(marker_items) == 1:
            self._rename_item(product_id, marker_items[0])
            return None

        if marker_items:
            item_ids = ", ".join(item_data["id"] for item_data in marker_items)
            error = (
                f"Product {product_id}: {len(marker_items)} renewal marker items found "
                f"({item_ids})."
            )
        else:
            error = f"Product {product_id}: renewal marker item not found."
        logger.error("%s", error)
        return error

    def _find_marker_items(self, product_id: str) -> list[dict[str, Any]]:
        product_filter = RQLQuery().n("product.id").eq(product_id)
        vendor_filter = RQLQuery().n("externalIds.vendor").in_([OLD_EXTERNAL_ID, NEW_EXTERNAL_ID])
        query = self.mpt_client.catalog.items.filter(product_filter & vendor_filter)
        return [product_item.to_dict() for product_item in query.iterate()]

    def _rename_item(self, product_id: str, item_data: dict[str, Any]) -> None:
        external_ids = item_data.get("externalIds") or {}
        if (
            item_data.get("name") == ITEM_NAME
            and item_data.get("description") == ITEM_DESCRIPTION
            and external_ids.get("vendor") == NEW_EXTERNAL_ID
        ):
            logger.info(
                "Product %s: item %s is already renamed, skipping.",
                product_id,
                item_data["id"],
            )
            return

        self.mpt_client.catalog.items.update(
            item_data["id"],
            {
                "name": ITEM_NAME,
                "description": ITEM_DESCRIPTION,
                "externalIds": {**external_ids, "vendor": NEW_EXTERNAL_ID},
            },
        )
        logger.info(
            "Product %s: renamed item %s to %s.",
            product_id,
            item_data["id"],
            NEW_EXTERNAL_ID,
        )
