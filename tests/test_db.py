import math

import numpy as np
import pandas as pd

from dataforge.db.sql_server import qualified_table_name, quote_identifier, split_table_name, to_db_value


def test_split_and_quote_table_names():
    assert split_table_name("Contacts") == ("dbo", "Contacts")
    assert split_table_name("crm.Contacts") == ("crm", "Contacts")
    assert qualified_table_name("crm.Contacts") == "[crm].[Contacts]"
    # A closing bracket can't break out of the quoted identifier.
    assert quote_identifier("x]; DROP TABLE y; --") == "[x]]; DROP TABLE y; --]"


def test_to_db_value():
    assert to_db_value(np.int64(5)) == 5 and type(to_db_value(np.int64(5))) is int
    assert to_db_value(np.float64(1.5)) == 1.5
    assert to_db_value(np.float64("nan")) is None
    assert to_db_value(math.nan) is None
    assert to_db_value(pd.NaT) is None
    assert to_db_value(np.bool_(True)) is True
    assert to_db_value(pd.Timestamp("2024-01-02")).year == 2024
    assert to_db_value("text") == "text"
