from studio_client import TestClient

from calc_flow_studio.app import create_app


def test_sql_check_reports_positions_using_the_native_parser(tmp_path):
    with TestClient(create_app(project_directory=tmp_path)) as client:
        valid = client.post(
            "/api/v3/sql/check", json={"source": "SELECT amount FROM a_table"}
        )
        invalid = client.post(
            "/api/v3/sql/check", json={"source": "SELECT\n  (1 FROM input"}
        )

    assert valid.status_code == 200, valid.text
    assert valid.json() == {"diagnostics": []}
    assert invalid.status_code == 200, invalid.text
    [diagnostic] = invalid.json()["diagnostics"]
    assert diagnostic["line"] == 2
    assert diagnostic["column"] == 6
    assert "Expected: ), found: FROM" in diagnostic["message"]
