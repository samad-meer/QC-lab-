"""
Each result of a certificate can be marked checked or queried at each review stage. A mark is never
edited or deleted: changing it adds a row and marks the old one replaced, so the database refuses any
other change, as it does for checklist answers.
"""

import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


FORWARD = """
CREATE OR REPLACE FUNCTION qclab_result_review_update_guard() RETURNS trigger AS $$
BEGIN
    IF OLD.replaced_at IS NOT NULL
       OR NEW.sample_id IS DISTINCT FROM OLD.sample_id
       OR NEW.certificate_id IS DISTINCT FROM OLD.certificate_id
       OR NEW.stage IS DISTINCT FROM OLD.stage
       OR NEW.line IS DISTINCT FROM OLD.line
       OR NEW.test_name IS DISTINCT FROM OLD.test_name
       OR NEW.mark IS DISTINCT FROM OLD.mark
       OR NEW.remark IS DISTINCT FROM OLD.remark
       OR NEW.marked_by_id IS DISTINCT FROM OLD.marked_by_id
       OR NEW.marked_at IS DISTINCT FROM OLD.marked_at THEN
        RAISE EXCEPTION 'qclab: a review mark is never edited — mark the result again';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER qclab_result_review_update_lock BEFORE UPDATE ON execution_resultreview
    FOR EACH ROW EXECUTE FUNCTION qclab_result_review_update_guard();
CREATE TRIGGER qclab_result_review_delete_lock BEFORE DELETE ON execution_resultreview
    FOR EACH ROW EXECUTE FUNCTION qclab_forbid();
CREATE TRIGGER qclab_result_review_no_truncate BEFORE TRUNCATE ON execution_resultreview
    FOR EACH STATEMENT EXECUTE FUNCTION qclab_no_truncate();
"""

REVERSE = """
DROP TRIGGER IF EXISTS qclab_result_review_no_truncate ON execution_resultreview;
DROP TRIGGER IF EXISTS qclab_result_review_delete_lock ON execution_resultreview;
DROP TRIGGER IF EXISTS qclab_result_review_update_lock ON execution_resultreview;
DROP FUNCTION IF EXISTS qclab_result_review_update_guard();
"""


def lockdown(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(FORWARD)


def unlock(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(REVERSE)


class Migration(migrations.Migration):

    dependencies = [
        ('certificates', '0006_signature_seal'),
        ('execution', '0004_reporting_fields'),
        ('lims', '0021_stage_checks_each_result'),
        ('quality', '0005_record_locks'),  # defines qclab_no_truncate()
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name='ResultReview',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('stage', models.CharField(max_length=30)),
                ('line', models.PositiveSmallIntegerField()),
                ('test_name', models.CharField(max_length=200)),
                ('mark', models.CharField(choices=[('CHECKED', 'Checked'), ('QUERY', 'Queried')], max_length=10)),
                ('remark', models.CharField(blank=True, max_length=500)),
                ('marked_at', models.DateTimeField(auto_now_add=True)),
                ('replaced_at', models.DateTimeField(blank=True, null=True)),
                ('change_reason', models.CharField(blank=True, max_length=500)),
                ('certificate', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='result_reviews', to='certificates.certificate')),
                ('marked_by', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('replaced_by', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('sample', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='result_reviews', to='lims.sample')),
            ],
            options={
                'ordering': ['marked_at', 'id'],
                'constraints': [models.UniqueConstraint(condition=models.Q(('replaced_at__isnull', True)), fields=('certificate', 'stage', 'line'), name='uniq_current_result_review')],
            },
        ),
        migrations.RunPython(lockdown, unlock),
    ]
